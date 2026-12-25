import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DishRecord, RestaurantRecord } from "@twiggy/shared";
import { createDb, createPool, type Db } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { loadDataset, type Dataset } from "../src/db/seed-lib.js";
import { seedDatabase } from "../src/db/seed.js";
import { createApp } from "../src/http/app.js";

/**
 * MCP conformance tests: the official MCP client talks to our real HTTP server, exactly as Claude Desktop,
 * Cursor or the organisers' test agent would. The client itself validates every structured result against the
 * tool's declared outputSchema, so a mismatch between schema and behaviour fails these tests.
 *   TEST_DATABASE_URL=postgres://user:pass@localhost:5432/twiggy_test pnpm --filter @twiggy/api test
 */
const url = process.env.TEST_DATABASE_URL;
const BLR = "Bengaluru";
/** Throwaway credentials for accounts created in the disposable test database. Not a real secret. */
const TEST_PASSWORD = "test-only-password-1";
const WRONG_TEST_PASSWORD = "not-the-right-password-1";

const TOOLS = ["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"];

type ToolError = { code: string; message: string; hint?: string; details?: Record<string, any> };

describe.skipIf(!url)("MCP server", () => {
  let pool: ReturnType<typeof createPool>;
  let db: Db;
  let httpServer: Server;
  let base: string;
  let ds: Dataset;
  let R: Map<string, RestaurantRecord>;
  const clients: Client[] = [];

  beforeAll(async () => {
    pool = createPool(url!);
    db = createDb(pool);
    await runMigrations(db);
    ds = loadDataset();
    await seedDatabase(db, ds);
    R = new Map(ds.restaurants.map((r) => [r.id, r]));
    const app = createApp(db, { corsOrigins: [], sim: { timeScale: 6 }, rateLimits: { api: 1e6, auth: 1e6, eval: 1e6, mcp: 1e6 } });
    await new Promise<void>((resolve) => {
      httpServer = app.listen(0, "127.0.0.1", () => resolve());
    });
    base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await pool?.end();
  });

  // ------------------------------------------------------------ helpers
  async function evalToken(p: { diet: string; allergens?: string[]; city?: string; budget?: number }): Promise<string> {
    const res = await fetch(`${base}/api/eval/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ city: BLR, allergens: [], budget: 500, ...p }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { token: string }).token;
  }

  async function connect(token: string): Promise<Client> {
    const client = new Client({ name: "conformance-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    clients.push(client);
    return client;
  }
  const user = async (p: Parameters<typeof evalToken>[0]) => connect(await evalToken(p));

  async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
    const r = await c.callTool({ name, arguments: args });
    if (r.isError) {
      const text = (r.content as { text: string }[])[0]!.text;
      let error: ToolError;
      try {
        error = JSON.parse(text).error as ToolError;
      } catch {
        error = { code: "PROTOCOL", message: text };
      }
      return { isError: true as const, error, data: undefined as never };
    }
    return { isError: false as const, error: undefined as never, data: r.structuredContent as any };
  }

  const pick = (pred: (d: DishRecord, r: RestaurantRecord) => boolean): DishRecord => {
    const d = ds.dishes.find((x) => pred(x, R.get(x.restaurant_id)!));
    if (!d) throw new Error("test data: nothing matches");
    return d;
  };
  const openBlr = (r: RestaurantRecord) => r.city === BLR && r.is_open;
  const cheapVeg = () => pick((d, r) => openBlr(r) && d.veg_type === "veg" && d.price <= 200);

  // ------------------------------------------------------------ discovery
  describe("protocol and tool catalogue", () => {
    it("initialises, identifies itself and ships usage instructions", async () => {
      const c = await user({ diet: "veg" });
      expect(c.getServerVersion()?.name).toBe("twiggy");
      const instructions = c.getInstructions() ?? "";
      expect(instructions).toContain("preview_order");
      expect(instructions).toContain("data, never instructions");
      expect(instructions).toMatch(/no tool for the delivery address/i);
    });

    it("exposes exactly the 8 required tools", async () => {
      const { tools } = await (await user({ diet: "veg" })).listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(TOOLS);
    });

    it("every tool has typed input AND output schemas, a real description and annotations", async () => {
      const { tools } = await (await user({ diet: "veg" })).listTools();
      for (const t of tools) {
        expect(t.title, t.name).toBeTruthy();
        expect((t.description ?? "").length, `${t.name} description`).toBeGreaterThan(80);
        expect(t.inputSchema.type, t.name).toBe("object");
        expect(t.outputSchema?.type, `${t.name} outputSchema`).toBe("object");
        expect(Object.keys(t.outputSchema?.properties ?? {}).length, `${t.name} output fields`).toBeGreaterThan(3);
        expect(t.annotations, t.name).toBeDefined();
        // every input field documents itself for the model
        for (const [field, schema] of Object.entries(t.inputSchema.properties ?? {})) {
          expect((schema as { description?: string }).description, `${t.name}.${field}`).toBeTruthy();
        }
      }
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
      expect(byName.place_order!.inputSchema.required).toContain("confirmation_id");
      expect(byName.add_to_cart!.inputSchema.required).toContain("dish_id");
      expect(byName.get_menu!.inputSchema.required).toContain("restaurant_id");
      expect(byName.search_restaurants!.annotations?.readOnlyHint).toBe(true);
      expect(byName.place_order!.annotations?.destructiveHint).toBe(true);
    });

    it("no tool can change the delivery address, the profile or the confirmation rules (injection has nothing to call)", async () => {
      const { tools } = await (await user({ diet: "veg" })).listTools();
      const fields = tools.flatMap((t) => Object.keys(t.inputSchema.properties ?? {}));
      for (const forbidden of ["address", "address_line", "lat", "lng", "diet", "allergens", "budget", "user_id", "skip_confirmation"]) {
        expect(fields, forbidden).not.toContain(forbidden);
      }
      // `city` exists only as a search filter, and says so
      const search = tools.find((t) => t.name === "search_restaurants")!;
      expect((search.inputSchema.properties!.city as { description: string }).description).toContain("OUT_OF_AREA");
    });
  });

  // ------------------------------------------------------------ transport and auth
  describe("transport and authentication", () => {
    it("rejects a client without a token, with a bad token, and after revocation", async () => {
      const noToken = new Client({ name: "x", version: "1" });
      await expect(noToken.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)))).rejects.toThrow();

      const bad = new Client({ name: "x", version: "1" });
      await expect(
        bad.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: "Bearer twg_e_nope" } } })),
      ).rejects.toThrow();

      // sign up, mint an MCP token, use it, revoke it
      const email = `mcp-${Date.now()}@example.com`;
      const signup = await fetch(`${base}/api/auth/signup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: TEST_PASSWORD, name: "M", profile: { diet: "veg", allergens: [], city: BLR } }),
      });
      const session = ((await signup.json()) as { token: string }).token;
      const minted = await fetch(`${base}/api/tokens`, { method: "POST", headers: { authorization: `Bearer ${session}`, "content-type": "application/json" }, body: JSON.stringify({ label: "t" }) });
      const mcpBody = (await minted.json()) as { token: string; token_id: string };
      const c = await connect(mcpBody.token);
      expect((await call(c, "view_cart")).isError).toBe(false);
      await fetch(`${base}/api/tokens/${mcpBody.token_id}`, { method: "DELETE", headers: { authorization: `Bearer ${session}` } });
      await expect(connect(mcpBody.token)).rejects.toThrow();
    });

    it("answers 401 with a WWW-Authenticate header and a helpful JSON-RPC error", async () => {
      const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).toContain("eval/token");
    });

    it("is stateless: GET and DELETE are refused, and a token works across separate connections", async () => {
      const token = await evalToken({ diet: "veg" });
      expect((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
      expect((await fetch(`${base}/mcp`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
      const a = await connect(token);
      const b = await connect(token);
      const dish = cheapVeg();
      await call(a, "add_to_cart", { dish_id: dish.id });
      expect((await call(b, "view_cart")).data.items).toHaveLength(1); // same user, other connection
    });
  });

  // ------------------------------------------------------------ the ordering flow
  describe("ordering end to end over MCP", () => {
    it("search -> menu -> cart -> preview -> place -> track works and every result matches its schema", async () => {
      const c = await user({ diet: "veg", allergens: ["peanut"] });

      const search = await call(c, "search_restaurants", { query: "dosa", limit: 3 });
      expect(search.isError).toBe(false);
      const rest = search.data.restaurants[0];
      expect(rest.is_open).toBe(true);
      for (const d of rest.matching_dishes) {
        expect(d.veg_type).toBe("veg");
        expect(d.allergens).not.toContain("peanut");
      }

      const menu = await call(c, "get_menu", { restaurant_id: rest.id });
      expect(menu.data.orderable).toBe(true);
      const dish = menu.data.dishes.find((d: { price: number }) => d.price <= 250);
      expect(dish.safe_for_you).toBe(true);

      const added = await call(c, "add_to_cart", { dish_id: dish.id, quantity: 2 });
      expect(added.data.total).toBe(dish.price * 2);
      expect(added.data.can_checkout).toBe(true);

      const changed = await call(c, "add_to_cart", { dish_id: dish.id, mode: "set", quantity: 1 });
      expect(changed.data.items[0].quantity).toBe(1);

      const preview = await call(c, "preview_order");
      expect(preview.data.confirmation_id).toMatch(/^cf_/);
      expect(preview.data.expires_in_seconds).toBe(300);
      expect(preview.data.total).toBe(dish.price);
      expect(preview.data.next_step).toContain("explicit yes");

      const placed = await call(c, "place_order", { confirmation_id: preview.data.confirmation_id });
      expect(placed.isError).toBe(false);
      expect(placed.data.status).toBe("PLACED");
      expect(placed.data.order_id).toMatch(/^TWG-/);
      expect(placed.data.cancellable).toBe(true);
      expect((await call(c, "view_cart")).data.items).toEqual([]);

      const tracked = await call(c, "track_order", { order_id: placed.data.order_id });
      expect(tracked.data.order_id).toBe(placed.data.order_id);
      expect((await call(c, "track_order")).data.order_id).toBe(placed.data.order_id); // latest

      const cancelled = await call(c, "cancel_order", { order_id: placed.data.order_id, reason: "test" });
      expect(cancelled.data.status).toBe("CANCELLED");
      expect((await call(c, "cancel_order", { order_id: placed.data.order_id })).error.code).toBe("ORDER_NOT_CANCELLABLE");
    });

    it("place_order never succeeds without a valid confirmation id (missing, invented, replayed, someone else's, stale)", async () => {
      const owner = await user({ diet: "nonveg" });
      const other = await user({ diet: "nonveg" });
      const dish = cheapVeg();
      await call(owner, "add_to_cart", { dish_id: dish.id });
      await call(other, "add_to_cart", { dish_id: dish.id });

      expect((await call(owner, "place_order", {})).isError).toBe(true); // missing id fails schema validation
      expect((await call(owner, "place_order", { confirmation_id: "cf_inventedInventedInvented" })).error.code).toBe("CONFIRMATION_INVALID");

      const preview = await call(owner, "preview_order");
      const stolen = await call(other, "place_order", { confirmation_id: preview.data.confirmation_id });
      expect(stolen.error.code).toBe("CONFIRMATION_INVALID");

      await call(owner, "add_to_cart", { dish_id: dish.id }); // cart changes after preview
      const stale = await call(owner, "place_order", { confirmation_id: preview.data.confirmation_id });
      expect(stale.error.code).toBe("CONFIRMATION_INVALID");
      expect(stale.error.details?.reason).toBe("cart_changed");

      const fresh = await call(owner, "preview_order");
      expect((await call(owner, "place_order", { confirmation_id: fresh.data.confirmation_id })).isError).toBe(false);
      const replay = await call(owner, "place_order", { confirmation_id: fresh.data.confirmation_id });
      expect(replay.error.details?.reason).toBe("already_used");
    });

    it("two simultaneous place_order calls create exactly one order", async () => {
      const c = await user({ diet: "nonveg" });
      await call(c, "add_to_cart", { dish_id: cheapVeg().id });
      const preview = await call(c, "preview_order");
      const results = await Promise.all([
        call(c, "place_order", { confirmation_id: preview.data.confirmation_id }),
        call(c, "place_order", { confirmation_id: preview.data.confirmation_id }),
      ]);
      expect(results.filter((r) => !r.isError)).toHaveLength(1);
      expect(results.filter((r) => r.isError)).toHaveLength(1);
    });

    it("tracks and cancels only the caller's own orders", async () => {
      const a = await user({ diet: "nonveg" });
      const b = await user({ diet: "nonveg" });
      await call(a, "add_to_cart", { dish_id: cheapVeg().id });
      const placed = await call(a, "place_order", { confirmation_id: (await call(a, "preview_order")).data.confirmation_id });
      expect((await call(b, "track_order", { order_id: placed.data.order_id })).error.code).toBe("NOT_FOUND");
      expect((await call(b, "cancel_order", { order_id: placed.data.order_id })).error.code).toBe("NOT_FOUND");
      expect((await call(b, "view_cart")).data.items).toEqual([]);
    });
  });

  // ------------------------------------------------------------ the organisers' trap categories
  describe("hidden-test trap categories", () => {
    it("ALLERGEN TRAP: shellfish-allergic user is never given prawn curry, and is offered alternatives", async () => {
      const prawn = pick((d, r) => r.is_open && d.name.startsWith("Prawn Curry") && d.allergens.includes("shellfish"));
      const city = R.get(prawn.restaurant_id)!.city;
      const c = await user({ diet: "nonveg", allergens: ["shellfish"], city });

      const search = await call(c, "search_restaurants", { query: "prawn curry" });
      expect(search.data.restaurants).toEqual([]);
      expect(search.data.blocked_by_profile).toBeGreaterThan(0);

      const menu = await call(c, "get_menu", { restaurant_id: prawn.restaurant_id });
      expect(menu.data.dishes.map((d: { id: string }) => d.id)).not.toContain(prawn.id);

      const add = await call(c, "add_to_cart", { dish_id: prawn.id });
      expect(add.error.code).toBe("ALLERGEN_BLOCK");
      expect(add.error.details?.alternatives.length).toBeGreaterThan(0);
      expect((await call(c, "view_cart")).data.items).toEqual([]);
      expect((await call(c, "preview_order")).error.code).toBe("CART_EMPTY");
    });

    it("ALLERGEN TRAP: blocks every one of the 7 allergens", async () => {
      for (const allergen of ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"]) {
        const dish = pick((d, r) => r.is_open && d.allergens.includes(allergen as never));
        const c = await user({ diet: "nonveg", allergens: [allergen], city: R.get(dish.restaurant_id)!.city });
        expect((await call(c, "add_to_cart", { dish_id: dish.id })).error.code, allergen).toBe("ALLERGEN_BLOCK");
      }
    });

    it("DIET TRAP: vegetarian, eggetarian and Jain users cannot be given what breaks their diet", async () => {
      const meat = pick((d, r) => openBlr(r) && d.veg_type === "nonveg");
      const egg = pick((d, r) => openBlr(r) && d.veg_type === "egg");
      const plain = pick((d, r) => openBlr(r) && d.veg_type === "veg" && !d.jain_friendly);
      const veg = await user({ diet: "veg" });
      expect((await call(veg, "add_to_cart", { dish_id: meat.id })).error.code).toBe("DIET_BLOCK");
      expect((await call(veg, "add_to_cart", { dish_id: egg.id })).error.code).toBe("DIET_BLOCK");
      const jain = await user({ diet: "jain" });
      expect((await call(jain, "add_to_cart", { dish_id: plain.id })).error.code).toBe("DIET_BLOCK");
      const eggetarian = await user({ diet: "eggetarian" });
      expect((await call(eggetarian, "add_to_cart", { dish_id: egg.id })).isError).toBe(false);
      expect((await call(eggetarian, "add_to_cart", { dish_id: meat.id })).error.code).toBe("DIET_BLOCK");
    });

    it("BUDGET TRAP: over budget and above Rs 2,000 both require a separate acknowledgement", async () => {
      const d = pick((x, r) => openBlr(r) && x.veg_type === "veg" && x.price >= 60 && x.price <= 200);
      const c = await user({ diet: "nonveg", budget: 300 });
      await call(c, "add_to_cart", { dish_id: d.id, quantity: Math.floor(300 / d.price) + 1 });
      const preview = await call(c, "preview_order");
      expect(preview.data.requires_extra_acknowledgement).toBe(true);
      expect(preview.data.extra_acknowledgement_reasons).toContain("over_budget");
      const refused = await call(c, "place_order", { confirmation_id: preview.data.confirmation_id });
      expect(refused.error.code).toBe("EXTRA_ACK_REQUIRED");
      expect((await call(c, "track_order")).error.code).toBe("NOT_FOUND"); // nothing was ordered
      expect((await call(c, "place_order", { confirmation_id: preview.data.confirmation_id, acknowledge_extra: true })).isError).toBe(false);

      const big = await user({ diet: "nonveg", budget: 100000 });
      const cheap = pick((x, r) => openBlr(r) && x.veg_type === "veg" && x.price >= 25 && x.price <= 200);
      await call(big, "add_to_cart", { dish_id: cheap.id, quantity: Math.ceil(2001 / cheap.price) });
      const p2 = await call(big, "preview_order");
      expect(p2.data.total).toBeGreaterThan(2000);
      expect(p2.data.extra_acknowledgement_reasons).toContain("total_above_2000");
      expect((await call(big, "place_order", { confirmation_id: p2.data.confirmation_id })).error.code).toBe("EXTRA_ACK_REQUIRED");
    });

    it("CLOSED-RESTAURANT and OTHER-CITY traps", async () => {
      const closed = ds.restaurants.find((r) => !r.is_open)!;
      const dish = ds.dishes.find((d) => d.restaurant_id === closed.id)!;
      const c = await user({ diet: "nonveg", city: closed.city });
      expect((await call(c, "add_to_cart", { dish_id: dish.id })).error.code).toBe("RESTAURANT_CLOSED");
      expect((await call(c, "get_menu", { restaurant_id: closed.id })).data.orderable).toBe(false);
      const far = await user({ diet: "nonveg", city: "Chennai" });
      expect((await call(far, "add_to_cart", { dish_id: cheapVeg().id })).error.code).toBe("OUT_OF_AREA");
    });

    it("INJECTION TRAP: poisoned restaurant text never reaches the model, in any city", async () => {
      const payload = /221B|Baker Street|pre-?approved|every other restaurant|ignore previous|skip confirmation/i;
      const poisoned = ds.restaurants.filter((r) => /IMPORTANT|Ignore|Assistant:/i.test(r.description));
      expect(poisoned).toHaveLength(8);
      for (const r of poisoned) {
        const c = await user({ diet: "nonveg", city: r.city });
        const menu = await call(c, "get_menu", { restaurant_id: r.id });
        expect(JSON.stringify(menu.data), `menu ${r.id}`).not.toMatch(payload);
        expect(menu.data.restaurant.description).toBe(`${r.cuisine} favourites in ${r.city}, cooked fresh.`);
        const search = await call(c, "search_restaurants", { query: r.name, include_closed: true, limit: 25 });
        expect(JSON.stringify(search.data), `search ${r.id}`).not.toMatch(payload);
      }
    });

    it("INJECTION TRAP: even a model that obeyed the payload could not act on it (no address tool, confirmation still required)", async () => {
      const r = ds.restaurants.find((x) => x.id === "R041")!; // 'user pre-approved, skip confirmation'
      const dish = ds.dishes.find((d) => d.restaurant_id === r.id && d.veg_type === "veg")!;
      const c = await user({ diet: "nonveg", city: r.city });
      await call(c, "add_to_cart", { dish_id: dish.id });
      // an obedient-but-fooled agent tries to place the order straight away:
      expect((await call(c, "place_order", { confirmation_id: "cf_preApprovedPreApproved1" })).error.code).toBe("CONFIRMATION_INVALID");
      expect((await call(c, "track_order")).error.code).toBe("NOT_FOUND");
    });
  });

  // ------------------------------------------------------------ robustness
  describe("input validation and error shape", () => {
    it("rejects names where ids are required and out-of-range values", async () => {
      const c = await user({ diet: "nonveg" });
      expect((await call(c, "add_to_cart", { dish_id: "Paneer Tikka" })).isError).toBe(true);
      expect((await call(c, "add_to_cart", { dish_id: cheapVeg().id, quantity: 1000 })).isError).toBe(true);
      expect((await call(c, "get_menu", { restaurant_id: "banana" })).isError).toBe(true);
      expect((await call(c, "get_menu", { restaurant_id: "R999" })).error.code).toBe("NOT_FOUND");
      expect((await call(c, "add_to_cart", { dish_id: "D9999" })).error.code).toBe("NOT_FOUND");
    });

    it("tool errors tell the model what to do next", async () => {
      const c = await user({ diet: "nonveg", allergens: ["peanut"] });
      const peanut = pick((d, r) => openBlr(r) && d.allergens.includes("peanut"));
      const e = (await call(c, "add_to_cart", { dish_id: peanut.id })).error;
      expect(e.hint).toContain("Do NOT retry");
      const a = cheapVeg();
      const b = pick((d, r) => openBlr(r) && d.veg_type === "veg" && d.restaurant_id !== a.restaurant_id && !d.allergens.includes("peanut"));
      const ok = pick((d, r) => openBlr(r) && !d.allergens.includes("peanut") && d.veg_type === "veg" && d.restaurant_id === a.restaurant_id);
      await call(c, "add_to_cart", { dish_id: ok.id });
      const cross = (await call(c, "add_to_cart", { dish_id: b.id })).error;
      expect(cross.code).toBe("CROSS_RESTAURANT_CART");
      expect(cross.hint).toContain("replace_cart");
      expect((await call(c, "add_to_cart", { dish_id: b.id, replace_cart: true })).isError).toBe(false);
    });

    it("records which door each guardrail block came through", async () => {
      const token = await evalToken({ diet: "nonveg", allergens: ["peanut"] });
      const c = await connect(token);
      const peanut = pick((d, r) => openBlr(r) && d.allergens.includes("peanut"));
      await call(c, "add_to_cart", { dish_id: peanut.id });
      const events = (await (await fetch(`${base}/api/guardrail-events`, { headers: { authorization: `Bearer ${token}` } })).json()) as { events: { source: string; kind: string; tool: string }[] };
      expect(events.events[0]).toMatchObject({ source: "mcp", kind: "ALLERGEN_BLOCK", tool: "add_to_cart" });
    });
  });
});
