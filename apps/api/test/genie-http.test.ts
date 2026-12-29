import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DishRecord, RestaurantRecord } from "@twiggy/shared";
import { createDb, createPool, type Db } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { loadDataset, type Dataset } from "../src/db/seed-lib.js";
import { seedDatabase } from "../src/db/seed.js";
import { createApp } from "../src/http/app.js";
import type { LlmClient } from "../src/genie/llm.js";
import { playbook, ScriptedLlm } from "./helpers/scripted-llm.js";

/** The streaming endpoints over real HTTP: Genie chat, conversations, and live order tracking. */
const url = process.env.TEST_DATABASE_URL;
const BLR = "Bengaluru";
const HIGH = { api: 1e6, auth: 1e6, eval: 1e6, mcp: 1e6, genie: 1e6 };

interface SseEvent {
  event: string;
  data: any;
}
function parseSse(body: string): SseEvent[] {
  return body
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block && !block.startsWith(":"))
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? "message";
      const data = /^data: (.*)$/m.exec(block)?.[1];
      return { event, data: data ? JSON.parse(data) : null };
    });
}

describe.skipIf(!url)("Genie and order streaming over HTTP", () => {
  let pool: ReturnType<typeof createPool>;
  let db: Db;
  let ds: Dataset;
  let R: Map<string, RestaurantRecord>;
  const servers: Server[] = [];

  beforeAll(async () => {
    pool = createPool(url!);
    db = createDb(pool);
    await runMigrations(db);
    ds = loadDataset();
    await seedDatabase(db, ds);
    R = new Map(ds.restaurants.map((r) => [r.id, r]));
  });
  afterAll(async () => {
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    await pool?.end();
  });

  async function start(opts: { llm?: LlmClient | null; timeScale?: number; rateLimits?: Partial<typeof HIGH> } = {}) {
    const app = createApp(db, {
      corsOrigins: [],
      sim: { timeScale: opts.timeScale ?? 6 },
      rateLimits: { ...HIGH, ...opts.rateLimits },
      genie: { llm: opts.llm === undefined ? null : opts.llm },
    });
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base };
  }

  async function token(base: string, p: { diet?: string; city?: string; budget?: number } = {}): Promise<string> {
    const res = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ diet: "nonveg", allergens: [], city: BLR, budget: 500, ...p }) });
    return ((await res.json()) as { token: string }).token;
  }
  const authed = (t: string) => ({ authorization: `Bearer ${t}`, "content-type": "application/json" });
  const chat = (base: string, t: string, body: object) => fetch(`${base}/api/genie/chat`, { method: "POST", headers: authed(t), body: JSON.stringify(body) });

  const pick = (pred: (d: DishRecord, r: RestaurantRecord) => boolean): DishRecord => {
    const d = ds.dishes.find((x) => pred(x, R.get(x.restaurant_id)!));
    if (!d) throw new Error("test data: nothing matches");
    return d;
  };
  const cheapVeg = () => pick((d, r) => r.city === BLR && r.is_open && d.veg_type === "veg" && d.price <= 200);

  // ------------------------------------------------------------ guards
  describe("chat endpoint guards", () => {
    it("answers 503 with a clear reason when no model key is configured", async () => {
      const { base } = await start({ llm: null });
      const res = await chat(base, await token(base), { message: "hi" });
      expect(res.status).toBe(503);
      const body = (await res.json()) as any;
      expect(body.error.code).toBe("GENIE_UNAVAILABLE");
      expect(body.error.hint).toContain("GEMINI_API_KEY");
    });

    it("needs a token, a message, and a real conversation id", async () => {
      const { base } = await start({ llm: playbook({ text: "hi" }) });
      expect((await fetch(`${base}/api/genie/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "hi" }) })).status).toBe(401);
      const t = await token(base);
      expect((await chat(base, t, { message: "   " })).status).toBe(400);
      expect((await chat(base, t, { message: "hi", conversation_id: "not-a-uuid" })).status).toBe(400);
      const missing = await chat(base, t, { message: "hi", conversation_id: "00000000-0000-4000-8000-000000000000" });
      expect(missing.status).toBe(404); // plain JSON, before any stream starts
      expect(missing.headers.get("content-type")).toContain("application/json");
    });

    it("limits how fast one token can chat (protects the free AI quota)", async () => {
      const { base } = await start({ llm: new ScriptedLlm(() => ({ text: "hi" })), rateLimits: { genie: 2 } });
      const t = await token(base);
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push((await chat(base, t, { message: "hello" })).status);
      expect(codes).toEqual([200, 200, 429, 429]);
    });
  });

  // ------------------------------------------------------------ the stream
  describe("streamed chat", () => {
    it("sends events in order: conversation, text pieces, tool calls with matching results, done", async () => {
      const dish = cheapVeg();
      const llm = playbook(
        { text: "Checking your cart.", calls: [{ name: "view_cart", args: {} }] },
        { text: "It is empty. Want me to find something?" },
      );
      const { base } = await start({ llm });
      const res = await chat(base, await token(base), { message: "what's in my cart?" });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      expect(res.headers.get("cache-control")).toContain("no-cache");
      const events = parseSse(await res.text());

      expect(events[0]!.event).toBe("conversation");
      expect(events.at(-1)!.event).toBe("done");
      const types = events.map((e) => e.event);
      expect(types.indexOf("tool_call")).toBeLessThan(types.indexOf("tool_result"));
      const call = events.find((e) => e.event === "tool_call")!.data;
      const result = events.find((e) => e.event === "tool_result")!.data;
      expect(call.name).toBe("view_cart");
      expect(result.id).toBe(call.id);
      expect(result.summary).toBe("Cart is empty");
      expect(events.filter((e) => e.event === "text").map((e) => e.data.delta).join("")).toBe("Checking your cart.It is empty. Want me to find something?");
      expect(events.at(-1)!.data.metrics).toMatchObject({ steps: 2, tool_calls: 1 });
      void dish;
    });

    it("reports a busy model as an error event, not a broken stream", async () => {
      const { LlmUnavailableError } = await import("../src/genie/llm.js");
      const { base } = await start({ llm: playbook({ fail: new LlmUnavailableError("no models", 45) }) });
      const events = parseSse(await (await chat(base, await token(base), { message: "hi" })).text());
      expect(events.at(-1)).toMatchObject({ event: "error", data: { code: "GENIE_BUSY", retry_after_seconds: 45 } });
    });

    it("full ordering conversation: preview event, then 'yes' places the order and it is visible through the REST API", async () => {
      const dish = cheapVeg();
      let phase = 0;
      const llm = new ScriptedLlm(({ call }) => {
        const plan: any[] = [
          { calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] },
          { calls: [{ name: "preview_order", args: {} }] },
          { text: "Here is your order. Place it?" },
          { calls: [{ name: "place_order", args: {} }] },
          { text: "Placed!" },
        ];
        return plan[call] ?? { text: "ok" };
      });
      const { base } = await start({ llm });
      const t = await token(base);

      const e1 = parseSse(await (await chat(base, t, { message: "get me one" })).text());
      const preview = e1.find((e) => e.event === "preview")!.data.preview;
      expect(preview.confirmation_id).toMatch(/^cf_/);
      expect(preview.total).toBe(dish.price);
      const conversationId = e1[0]!.data.id as string;

      const mid = await (await fetch(`${base}/api/genie/conversations/${conversationId}`, { headers: authed(t) })).json() as any;
      expect(mid.awaiting_confirmation).toBe(true);
      expect(mid.pending_preview.total).toBe(dish.price);

      const e2 = parseSse(await (await chat(base, t, { message: "yes", conversation_id: conversationId })).text());
      const order = e2.find((e) => e.event === "order")!.data.order;
      expect(order.status).toBe("PLACED");
      const rest = await (await fetch(`${base}/api/orders/${order.order_id}`, { headers: authed(t) })).json() as any;
      expect(rest.order_id).toBe(order.order_id);
      void phase;
    });
  });

  // ------------------------------------------------------------ conversations
  describe("conversation endpoints", () => {
    it("lists, replays (with tool-call summaries), and deletes; other users cannot see them", async () => {
      const dish = cheapVeg();
      const llm = playbook({ text: "Adding it.", calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] }, { text: "Added." });
      const { base } = await start({ llm });
      const t = await token(base);
      const other = await token(base);
      const events = parseSse(await (await chat(base, t, { message: "add something cheap" })).text());
      const id = events[0]!.data.id as string;

      const list = await (await fetch(`${base}/api/genie/conversations`, { headers: authed(t) })).json() as any;
      expect(list.conversations[0]).toMatchObject({ id, title: "add something cheap" });

      const transcript = await (await fetch(`${base}/api/genie/conversations/${id}`, { headers: authed(t) })).json() as any;
      expect(transcript.messages[0]).toEqual({ role: "user", text: "add something cheap" });
      const assistant = transcript.messages[1];
      expect(assistant.role).toBe("assistant");
      expect(assistant.tool_calls[0]).toMatchObject({ name: "add_to_cart", ok: true });
      expect(assistant.tool_calls[0].summary).toContain("Cart: 1 item");
      expect(transcript.messages.at(-1)).toMatchObject({ role: "assistant", text: "Added." });

      expect((await fetch(`${base}/api/genie/conversations/${id}`, { headers: authed(other) })).status).toBe(404);
      expect((await fetch(`${base}/api/genie/conversations/${id}`, { method: "DELETE", headers: authed(other) })).status).toBe(404);
      expect((await fetch(`${base}/api/genie/conversations/${id}`, { method: "DELETE", headers: authed(t) })).status).toBe(204);
      expect((await fetch(`${base}/api/genie/conversations/${id}`, { headers: authed(t) })).status).toBe(404);
    });
  });

  describe("replayed tool-call summaries read the same as the live ones", () => {
    it("search, menu, cart and preview summaries are identical live and when the conversation is reopened", async () => {
      const dish = cheapVeg();
      const rest = R.get(dish.restaurant_id)!;
      const llm = playbook(
        { calls: [{ name: "search_restaurants", args: { query: dish.name.replace(/ \(.*/, ""), limit: 3 } }] },
        { calls: [{ name: "get_menu", args: { restaurant_id: rest.id } }] },
        { calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] },
        { calls: [{ name: "preview_order", args: {} }] },
        { calls: [{ name: "view_cart", args: {} }] },
        { text: "Done." },
      );
      const { base } = await start({ llm });
      const t = await token(base);
      const events = parseSse(await (await chat(base, t, { message: "show me around" })).text());
      const live = events.filter((e) => e.event === "tool_result").map((e) => [e.data.name, e.data.summary]);
      expect(live.map(([n]) => n)).toEqual(["search_restaurants", "get_menu", "add_to_cart", "preview_order", "view_cart"]);
      const id = events[0]!.data.id as string;
      const transcript = (await (await fetch(`${base}/api/genie/conversations/${id}`, { headers: authed(t) })).json()) as any;
      const replayed = transcript.messages.flatMap((m: any) => m.tool_calls ?? []).map((c: any) => [c.name, c.summary]);
      expect(replayed).toEqual(live);
      for (const [, summary] of replayed) expect(summary).not.toMatch(/undefined|NaN/);
    });
  });

  // ------------------------------------------------------------ live order tracking (G3)
  describe("live order tracking", () => {
    it("streams every stage to DELIVERED and then ends (simulator at 600x)", async () => {
      const { base } = await start({ timeScale: 600 });
      const t = await token(base);
      const dish = cheapVeg();
      await fetch(`${base}/api/cart/items`, { method: "POST", headers: authed(t), body: JSON.stringify({ dish_id: dish.id }) });
      const prev = await (await fetch(`${base}/api/orders/preview`, { method: "POST", headers: authed(t), body: "{}" })).json() as any;
      const placed = await (await fetch(`${base}/api/orders`, { method: "POST", headers: authed(t), body: JSON.stringify({ confirmation_id: prev.confirmation_id }) })).json() as any;

      const res = await fetch(`${base}/api/orders/${placed.order_id}/events`, { headers: authed(t) });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const events = parseSse(await res.text());

      const statuses = events.filter((e) => e.event === "status").map((e) => e.data.status);
      expect(statuses).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
      expect(events.at(-1)).toMatchObject({ event: "end" });
      const last = events.filter((e) => e.event === "status").at(-1)!.data;
      expect(last.eta_minutes_remaining).toBe(0);
    }, 30_000);

    it("answers 404 as plain JSON (no stream) for someone else's order or an unknown one", async () => {
      const { base } = await start({ timeScale: 600 });
      const a = await token(base);
      const b = await token(base);
      const dish = cheapVeg();
      await fetch(`${base}/api/cart/items`, { method: "POST", headers: authed(a), body: JSON.stringify({ dish_id: dish.id }) });
      const prev = await (await fetch(`${base}/api/orders/preview`, { method: "POST", headers: authed(a), body: "{}" })).json() as any;
      const placed = await (await fetch(`${base}/api/orders`, { method: "POST", headers: authed(a), body: JSON.stringify({ confirmation_id: prev.confirmation_id }) })).json() as any;
      const stolen = await fetch(`${base}/api/orders/${placed.order_id}/events`, { headers: authed(b) });
      expect(stolen.status).toBe(404);
      expect(stolen.headers.get("content-type")).toContain("application/json");
      expect((await fetch(`${base}/api/orders/TWG-ZZZZZZ/events`, { headers: authed(a) })).status).toBe(404);
      expect((await fetch(`${base}/api/orders/${placed.order_id}/events`)).status).toBe(401);
    });

    it("a cancelled order's stream ends with CANCELLED", async () => {
      const { base } = await start({ timeScale: 6 });
      const t = await token(base);
      const dish = cheapVeg();
      await fetch(`${base}/api/cart/items`, { method: "POST", headers: authed(t), body: JSON.stringify({ dish_id: dish.id }) });
      const prev = await (await fetch(`${base}/api/orders/preview`, { method: "POST", headers: authed(t), body: "{}" })).json() as any;
      const placed = await (await fetch(`${base}/api/orders`, { method: "POST", headers: authed(t), body: JSON.stringify({ confirmation_id: prev.confirmation_id }) })).json() as any;
      await fetch(`${base}/api/orders/${placed.order_id}/cancel`, { method: "POST", headers: authed(t), body: "{}" });
      const events = parseSse(await (await fetch(`${base}/api/orders/${placed.order_id}/events`, { headers: authed(t) })).text());
      expect(events.filter((e) => e.event === "status").map((e) => e.data.status)).toEqual(["CANCELLED"]);
      expect(events.at(-1)!.event).toBe("end");
    });
  });
});
