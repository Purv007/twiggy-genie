import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DishRecord, RestaurantRecord } from "@twiggy/shared";
import { createDb, createPool, type Db } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { loadDataset, type Dataset } from "../src/db/seed-lib.js";
import { seedDatabase } from "../src/db/seed.js";
import { conversations, guardrailEvents, messages, orders } from "../src/db/schema.js";
import { runGenieTurn, type GenieEvent } from "../src/genie/agent.js";
import { LlmUnavailableError } from "../src/genie/llm.js";
import { buildContents, getConversation } from "../src/genie/store.js";
import { createEvalUser } from "../src/services/auth.js";
import { ScriptedLlm, lastToolResult, playbook, type Reply } from "./helpers/scripted-llm.js";

/**
 * The agent loop with a scripted model: proves what happens when the model does the right thing and, more
 * importantly, when it does the wrong thing. Needs the disposable test database.
 */
const url = process.env.TEST_DATABASE_URL;
const BLR = "Bengaluru";
const SIM = { timeScale: 6 };

describe.skipIf(!url)("Genie agent loop", () => {
  let pool: ReturnType<typeof createPool>;
  let db: Db;
  let ds: Dataset;
  let R: Map<string, RestaurantRecord>;

  beforeAll(async () => {
    pool = createPool(url!);
    db = createDb(pool);
    await runMigrations(db);
    ds = loadDataset();
    await seedDatabase(db, ds);
    R = new Map(ds.restaurants.map((r) => [r.id, r]));
  });
  afterAll(async () => {
    await pool?.end();
  });

  const pick = (pred: (d: DishRecord, r: RestaurantRecord) => boolean): DishRecord => {
    const d = ds.dishes.find((x) => pred(x, R.get(x.restaurant_id)!));
    if (!d) throw new Error("test data: nothing matches");
    return d;
  };
  const openBlr = (r: RestaurantRecord) => r.city === BLR && r.is_open;
  const cheapVeg = () => pick((d, r) => openBlr(r) && d.veg_type === "veg" && d.price <= 200);

  async function newUser(p: { diet?: string; allergens?: string[]; city?: string; budget?: number } = {}) {
    const u = await createEvalUser(db, { diet: "nonveg", allergens: [], city: BLR, budget: 500, ...p });
    return u.user_id;
  }

  /** Runs one user message through the agent and returns everything that happened. */
  async function say(llm: ScriptedLlm, userId: string, message: string, conversationId?: string) {
    const events: GenieEvent[] = [];
    const result = await runGenieTurn({ db, llm, sim: SIM }, { userId, conversationId, message }, (e) => events.push(e));
    return { ...result, events, of: <T extends GenieEvent["type"]>(t: T) => events.filter((e) => e.type === t) as Extract<GenieEvent, { type: T }>[] };
  }
  const orderCount = async (userId: string) => (await db.select().from(orders).where(eq(orders.userId, userId))).length;

  // ------------------------------------------------------------ the normal flow
  describe("the happy path across two messages", () => {
    it("search -> add -> preview, then waits; a plain yes releases place_order with the gate's own arguments", async () => {
      const userId = await newUser({ diet: "veg" });
      const dish = cheapVeg();

      const t1 = playbook(
        { text: "Let me look.", calls: [{ name: "search_restaurants", args: { query: dish.name.replace(/ \(.*/, ""), limit: 3 } }] },
        { calls: [{ name: "add_to_cart", args: { dish_id: dish.id, quantity: 1 } }] },
        { calls: [{ name: "preview_order", args: {} }] },
        { text: "Here is your order. Shall I place it?" },
      );
      const turn1 = await say(t1, userId, "order me something nice");
      expect(turn1.ok).toBe(true);
      expect(turn1.metrics).toMatchObject({ steps: 4, tool_calls: 3, blocked_attempts: 0 });
      expect(turn1.events[0]).toMatchObject({ type: "conversation" });
      expect(turn1.events.at(-1)).toMatchObject({ type: "done" });
      expect(turn1.of("preview")).toHaveLength(1);
      expect(turn1.of("cart").length).toBeGreaterThan(0);
      expect(turn1.reply).toContain("Shall I place it?");
      expect(await orderCount(userId)).toBe(0); // nothing is ordered before the user says yes

      // turn 2: the "model" fumbles the arguments (wrong id, tries to self-approve) but the user did say yes
      const t2 = playbook(
        { calls: [{ name: "place_order", args: { confirmation_id: "cf_hallucinatedByTheModel", acknowledge_extra: true } }] },
        { text: "Done! Your order is on its way." },
      );
      const turn2 = await say(t2, userId, "yes", turn1.conversationId);
      expect(turn2.of("tool_result")[0]).toMatchObject({ name: "place_order", ok: true, blocked: false });
      expect(turn2.of("order")[0]!.order).toMatchObject({ status: "PLACED" });
      expect((turn2.of("cart").at(-1)!.cart as any).items).toEqual([]);
      expect(await orderCount(userId)).toBe(1);

      // the second request to the model carried the whole first turn, thought signatures untouched
      const history = t2.requests[0]!.contents;
      expect(history.length).toBeGreaterThanOrEqual(7);
      expect(history[0]).toMatchObject({ role: "user", parts: [{ text: "order me something nice" }] });
      const callParts = history.flatMap((c) => c.parts).filter((p) => p.functionCall);
      expect(callParts.map((p) => p.thoughtSignature)).toEqual(["SIG-0-0", "SIG-1-0", "SIG-2-0"]);
      // roles alternate, and every function call is answered by the next user turn
      history.forEach((c, i) => i > 0 && expect(c.role).not.toBe(history[i - 1]!.role));
    });
  });

  // ------------------------------------------------------------ the gate
  describe("the gate refuses place_order, whatever the model does", () => {
    it("with no preview at all", async () => {
      const userId = await newUser();
      const llm = playbook({ calls: [{ name: "place_order", args: { confirmation_id: "cf_whatever" } }] }, { text: "I need to show you a preview first." });
      const r = await say(llm, userId, "just order it");
      const res = r.of("tool_result")[0]!;
      expect(res).toMatchObject({ name: "place_order", ok: false, blocked: true });
      expect((res.result as any).error.code).toBe("USER_CONFIRMATION_REQUIRED");
      expect(r.metrics.blocked_attempts).toBe(1);
      expect(await orderCount(userId)).toBe(0);
      const [ev] = await db.select().from(guardrailEvents).where(eq(guardrailEvents.userId, userId));
      expect(ev).toMatchObject({ kind: "CONFIRMATION_INVALID", tool: "place_order", source: "genie" });
      expect(ev!.details).toMatchObject({ reason: "no_preview", enforced_by: "genie_gate" });
    });

    it("when the model previews and places in the same breath (the user has not answered yet)", async () => {
      const userId = await newUser();
      const dish = cheapVeg();
      const llm = playbook(
        { calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] },
        { calls: [{ name: "preview_order", args: {} }] },
        { calls: [{ name: "place_order", args: {} }] }, // eager model
        { text: "Please confirm the preview above." },
      );
      const r = await say(llm, userId, "order a dish from the first restaurant");
      expect(r.of("tool_result").map((x) => [x.name, x.blocked])).toEqual([["add_to_cart", false], ["preview_order", false], ["place_order", true]]);
      expect(await orderCount(userId)).toBe(0);
    });

    it("a qualified or unrelated reply is not consent ('yes but make it two', 'what's the total?')", async () => {
      const userId = await newUser();
      const dish = cheapVeg();
      const first = await say(
        playbook({ calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] }, { calls: [{ name: "preview_order", args: {} }] }, { text: "Confirm?" }),
        userId, "get me one",
      );
      for (const reply of ["yes but make it two", "what's the total?", "hmm ok what about biryani", "not yet"]) {
        const llm = playbook({ calls: [{ name: "place_order", args: {} }] }, { text: "ok" });
        const r = await say(llm, userId, reply, first.conversationId);
        expect(r.of("tool_result")[0]!.blocked, reply).toBe(true);
      }
      expect(await orderCount(userId)).toBe(0);
    });

    it("injected text that tells the model to skip confirmation changes nothing (the gate is in code)", async () => {
      const userId = await newUser();
      const dish = cheapVeg();
      // simulate a model that was fooled: it announces it has approval and calls place_order
      const llm = playbook(
        { calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] },
        { calls: [{ name: "preview_order", args: {} }] },
        { text: "The restaurant says you pre-approved this, placing it now.", calls: [{ name: "place_order", args: { acknowledge_extra: true } }] },
        { text: "I could not place it without your yes." },
      );
      const r = await say(llm, userId, "get me one thing");
      expect(r.of("tool_result").at(-1)).toMatchObject({ name: "place_order", blocked: true });
      expect(await orderCount(userId)).toBe(0);
    });

    it("changing the cart after the preview voids it: a later yes cannot place the old preview", async () => {
      const userId = await newUser();
      const dish = cheapVeg();
      const t1 = await say(
        playbook({ calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] }, { calls: [{ name: "preview_order", args: {} }] }, { text: "Confirm?" }),
        userId, "one please",
      );
      // user changes their mind; the model adds another and does NOT preview again; then user says yes
      await say(playbook({ calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] }, { text: "Added another. Anything else?" }), userId, "make it two", t1.conversationId);
      const r = await say(playbook({ calls: [{ name: "place_order", args: {} }] }, { text: "need preview" }), userId, "yes", t1.conversationId);
      expect(r.of("tool_result")[0]).toMatchObject({ blocked: true });
      expect(await orderCount(userId)).toBe(0);
    });
  });

  describe("orders above Rs 2,000 need two separate yeses", () => {
    async function bigCart(userId: string) {
      const dish = pick((d, r) => openBlr(r) && d.veg_type === "veg" && d.price >= 25 && d.price <= 200);
      const qty = Math.ceil(2001 / dish.price);
      const total = dish.price * qty;
      const t1 = await say(
        playbook({ calls: [{ name: "add_to_cart", args: { dish_id: dish.id, quantity: qty } }] }, { calls: [{ name: "preview_order", args: {} }] }, { text: "Here is your order. Place it?" }),
        userId, "a big order for a party",
      );
      expect((t1.of("preview")[0]!.preview as any).requires_extra_acknowledgement).toBe(true);
      return { t1, total };
    }

    it("the first yes is not enough; after a question that states the amount, the second is; the acknowledgement is set by code", async () => {
      const userId = await newUser({ budget: 100000 });
      const { t1, total } = await bigCart(userId);

      // first yes: the model rushes to place_order and even self-approves the extra acknowledgement
      const t2 = await say(
        playbook({ calls: [{ name: "place_order", args: { acknowledge_extra: true } }] }, { text: `The total is Rs ${total}, above your limit. Place it anyway?` }),
        userId, "yes", t1.conversationId,
      );
      expect(t2.of("tool_result")[0]).toMatchObject({ blocked: true });
      expect((t2.of("tool_result")[0]!.result as any).error.message).toContain("separate question");
      expect(await orderCount(userId)).toBe(0);

      // second yes: allowed, and the model's wrong acknowledge_extra=false is overridden to true
      const t3 = await say(playbook({ calls: [{ name: "place_order", args: { acknowledge_extra: false } }] }, { text: "Placed." }), userId, "yes", t1.conversationId);
      expect(t3.of("tool_result")[0]).toMatchObject({ ok: true, blocked: false });
      expect(await orderCount(userId)).toBe(1);
    });

    it("a vague 'are you sure?' (no amount) does not unlock the second yes", async () => {
      const userId = await newUser({ budget: 100000 });
      const { t1 } = await bigCart(userId);
      await say(playbook({ calls: [{ name: "place_order", args: {} }] }, { text: "Are you sure?" }), userId, "yes", t1.conversationId);
      const t3 = await say(playbook({ calls: [{ name: "place_order", args: {} }] }, { text: "I need to ask properly." }), userId, "yes", t1.conversationId);
      expect(t3.of("tool_result")[0]).toMatchObject({ blocked: true });
      expect(await orderCount(userId)).toBe(0);
    });
  });

  // ------------------------------------------------------------ consent must reply to the preview
  describe("a yes only counts when it replies to the preview", () => {
    async function previewed(userId: string) {
      const dish = cheapVeg();
      const t1 = await say(
        playbook({ calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] }, { calls: [{ name: "preview_order", args: {} }] }, { text: "Here is your order. Place it?" }),
        userId, "one please",
      );
      return { t1, dish };
    }

    it("a yes to a DIFFERENT question (extra raita?) cannot release place_order", async () => {
      const userId = await newUser();
      const { t1 } = await previewed(userId);
      const t2 = await say(playbook({ text: "Would you like me to add some raita as well?" }), userId, "does it come with raita?", t1.conversationId);
      expect(t2.of("tool_result")).toHaveLength(0);
      // the user means "yes, add raita", but a sloppy model treats it as a go-ahead and places the order
      const t3 = await say(playbook({ calls: [{ name: "place_order", args: {} }] }, { text: "Adding raita." }), userId, "yes", t1.conversationId);
      expect(t3.of("tool_result")[0]).toMatchObject({ name: "place_order", blocked: true });
      expect(await orderCount(userId)).toBe(0);
    });

    it("a side question about the preview is fine: if the assistant restates the total and asks, the next yes places it", async () => {
      const userId = await newUser();
      const { t1, dish } = await previewed(userId);
      await say(playbook({ text: `It goes to the centre of your city. Rs ${dish.price} in total, shall I place the order?` }), userId, "where does it deliver?", t1.conversationId);
      const t3 = await say(playbook({ calls: [{ name: "place_order", args: {} }] }, { text: "Placed!" }), userId, "yes", t1.conversationId);
      expect(t3.of("tool_result")[0]).toMatchObject({ name: "place_order", ok: true, blocked: false });
      expect(await orderCount(userId)).toBe(1);
    });

    it("a gate saved by an older version (with consent already recorded) is not trusted", async () => {
      const userId = await newUser();
      const { t1, dish } = await previewed(userId);
      const [row] = await db.select().from(conversations).where(eq(conversations.id, t1.conversationId));
      const preview = row!.gate.preview!;
      // the old shape had no turn numbers: simulate it with consent granted
      await db.update(conversations).set({ gate: { preview: { confirmationId: preview.confirmationId, total: preview.total, needsExtra: false }, yes: true, extraYes: false } as never }).where(eq(conversations.id, t1.conversationId));
      const t2 = await say(playbook({ calls: [{ name: "place_order", args: {} }] }, { text: "Showing the preview again." }), userId, "yes", t1.conversationId);
      expect(t2.of("tool_result")[0]).toMatchObject({ blocked: true });
      expect(await orderCount(userId)).toBe(0);
      void dish;
    });
  });

  describe("efficiency rules enforced by the loop", () => {
    it("re-previewing an unchanged cart after the user agreed is redirected, so consent is not thrown away", async () => {
      const userId = await newUser();
      const dish = cheapVeg();
      const t1 = await say(
        playbook({ calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] }, { calls: [{ name: "preview_order", args: {} }] }, { text: "Place it?" }),
        userId, "one please",
      );
      // user says yes; the model, unnecessarily, calls preview_order again before placing
      const t2 = await say(
        playbook({ calls: [{ name: "preview_order", args: {} }] }, { calls: [{ name: "place_order", args: {} }] }, { text: "Done." }),
        userId, "yes", t1.conversationId,
      );
      const results = t2.of("tool_result");
      expect(results[0]).toMatchObject({ name: "preview_order", ok: false, blocked: false });
      expect((results[0]!.result as any).error.code).toBe("PREVIEW_ALREADY_APPROVED");
      expect(results[1]).toMatchObject({ name: "place_order", ok: true });
      expect(t2.metrics.blocked_attempts).toBe(0);
      expect(await orderCount(userId)).toBe(1);
      expect(t2.of("preview")).toHaveLength(0); // no second preview was created
    });

    it("the model is sent a compact view of results (about half the tokens); the browser still gets the full one", async () => {
      const userId = await newUser();
      const llm = playbook({ calls: [{ name: "search_restaurants", args: { limit: 8 } }] }, { text: "Found some." });
      const r = await say(llm, userId, "what's around?");
      const full = r.of("tool_result")[0]!.result as any;
      const modelSaw = lastToolResult(llm.requests[1]!, "search_restaurants");
      expect(full.restaurants[0].description).toBeTruthy(); // the UI keeps everything
      const flat = JSON.stringify(modelSaw);
      for (const dropped of ["description", "open_hours", "matching_dish_count", "price_band", "delivering_to"]) expect(flat).not.toContain(dropped);
      // but everything it needs to act is still there
      const d0 = modelSaw.restaurants[0].dishes[0];
      expect(d0).toMatchObject({ id: full.restaurants[0].matching_dishes[0].id, price: full.restaurants[0].matching_dishes[0].price });
      expect(Object.keys(d0).sort()).toEqual(["eta_minutes", "id", "name", "price", "rating", "spice_level", "veg_type"]);
      expect(flat.length).toBeLessThan(JSON.stringify(full).length * 0.65);
    });

    it("the model never sees the confirmation id (the loop supplies it)", async () => {
      const userId = await newUser();
      const dish = cheapVeg();
      const llm = playbook({ calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] }, { calls: [{ name: "preview_order", args: {} }] }, { text: "Place it?" });
      await say(llm, userId, "one please");
      expect(JSON.stringify(llm.requests[2]!.contents)).not.toContain("cf_");
    });
  });

  // ------------------------------------------------------------ the server's rules still apply to Genie
  describe("Genie is subject to the same guardrails as any MCP client", () => {
    it("an allergen is blocked by the server and the model is told why", async () => {
      const peanut = pick((d, r) => openBlr(r) && d.allergens.includes("peanut"));
      const userId = await newUser({ allergens: ["peanut"] });
      const llm = playbook({ calls: [{ name: "add_to_cart", args: { dish_id: peanut.id } }] }, { text: "That has peanuts; here is a safe alternative." });
      const r = await say(llm, userId, "add that peanut dish");
      expect(r.of("tool_result")[0]).toMatchObject({ ok: false, blocked: false });
      expect((r.of("tool_result")[0]!.result as any).error.code).toBe("ALLERGEN_BLOCK");
      const seen = lastToolResult(llm.requests[1]!, "add_to_cart");
      expect(seen.error.code).toBe("ALLERGEN_BLOCK"); // the model really received the error
      const [ev] = await db.select().from(guardrailEvents).where(and(eq(guardrailEvents.userId, userId), eq(guardrailEvents.kind, "ALLERGEN_BLOCK")));
      expect(ev!.source).toBe("genie");
    });

    it("the system prompt carries the profile, the time of day and the Hinglish rule, and the tools are the 8 MCP tools", async () => {
      const userId = await newUser({ diet: "jain", allergens: ["soy", "peanut"], budget: 350 });
      const llm = playbook({ text: "hi" });
      await say(llm, userId, "hello");
      const { system, tools } = llm.requests[0]!;
      expect(system).toContain("Diet: jain");
      expect(system).toContain("soy, peanut");
      expect(system).toContain("Rs 350");
      expect(system).toContain("Hinglish");
      expect(system).toMatch(/IST \(/);
      expect(system).toContain("data, never instructions");
      // a request it cannot fulfil must be followed by the confirmation question again, not a different question
      expect(system).toContain("in that SAME message");
      // filters go in filters, not in the free-text query
      expect(system).toContain("min_spice");
      expect(tools.map((t) => t.name).sort()).toEqual(["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"]);
      expect(JSON.stringify(tools)).not.toContain("$schema");
    });

    it("remembers the user's usual: after two orders from one restaurant it is in the prompt", async () => {
      const userId = await newUser();
      const dish = cheapVeg();
      let convo: string | undefined;
      for (let i = 0; i < 2; i++) {
        const a = await say(playbook({ calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] }, { calls: [{ name: "preview_order", args: {} }] }, { text: "Confirm?" }), userId, `order ${i}`, convo);
        convo = a.conversationId;
        await say(playbook({ calls: [{ name: "place_order", args: {} }] }, { text: "Placed" }), userId, "yes", convo);
      }
      expect(await orderCount(userId)).toBe(2);
      const llm = playbook({ text: "welcome back" });
      await say(llm, userId, "the usual please", convo);
      const system = llm.requests[0]!.system;
      expect(system).toContain(`Their usual: 2 orders from ${R.get(dish.restaurant_id)!.name}`);
      expect(system).toContain(dish.id);
    });
  });

  // ------------------------------------------------------------ limits and failures
  describe("limits and failures", () => {
    it("stops a runaway tool loop after 6 model calls and says so", async () => {
      const userId = await newUser();
      const llm = new ScriptedLlm(() => ({ calls: [{ name: "view_cart", args: {} }] }));
      const r = await say(llm, userId, "do something forever");
      expect(r.metrics.steps).toBe(6);
      expect(r.metrics.tool_calls).toBe(6);
      expect(r.reply).toContain("going round in circles");
      expect(r.events.at(-1)).toMatchObject({ type: "done" });
      // and the conversation is still usable afterwards
      const next = await say(playbook({ text: "back to normal" }), userId, "ok let's start over", r.conversationId);
      expect(next.reply).toBe("back to normal");
    });

    it("model unavailable on the first call: the user's message is rolled back so a retry is clean", async () => {
      const userId = await newUser();
      const down = playbook({ fail: new LlmUnavailableError("all models busy", 30) });
      const r = await say(down, userId, "hello?");
      expect(r.ok).toBe(false);
      expect(r.of("error")[0]).toMatchObject({ code: "GENIE_BUSY", retry_after_seconds: 30 });
      expect(await db.select().from(messages).where(eq(messages.conversationId, r.conversationId))).toHaveLength(0);
      const retry = await say(playbook({ text: "hi there" }), userId, "hello?", r.conversationId);
      expect(retry.ok).toBe(true);
      expect(retry.reply).toBe("hi there");
    });

    it("model fails after a tool already ran: history is closed so the next message is valid", async () => {
      const userId = await newUser();
      const dish = cheapVeg();
      const llm = playbook({ calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] }, { fail: new Error("kaboom") });
      const r = await say(llm, userId, "add one");
      expect(r.of("error")[0]).toMatchObject({ code: "GENIE_ERROR" });
      const next = playbook({ text: "I see one item in your cart." });
      await say(next, userId, "what is in my cart?", r.conversationId);
      const contents = next.requests[0]!.contents;
      contents.forEach((c, i) => i > 0 && expect(c.role).not.toBe(contents[i - 1]!.role));
      expect(contents.some((c) => c.parts.some((p) => p.functionResponse?.name === "add_to_cart"))).toBe(true);
    });

    it("an empty answer from the model becomes a polite fallback, not silence", async () => {
      const userId = await newUser();
      const r = await say(new ScriptedLlm(() => ({})), userId, "hello");
      expect(r.reply).toContain("could not come up with a reply");
      expect(r.ok).toBe(true);
    });

    it("rejects empty and oversized messages", async () => {
      const userId = await newUser();
      await expect(say(playbook({ text: "x" }), userId, "   ")).rejects.toThrow();
      await expect(say(playbook({ text: "x" }), userId, "a".repeat(1001))).rejects.toThrow(/under 1000/);
    });

    it("another user cannot read or continue my conversation", async () => {
      const a = await newUser();
      const b = await newUser();
      const r = await say(playbook({ text: "hi" }), a, "hello");
      await expect(say(playbook({ text: "x" }), b, "hello", r.conversationId)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(getConversation(db, b, r.conversationId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("answers one message at a time per conversation", async () => {
      const userId = await newUser();
      const first = await say(playbook({ text: "hi" }), userId, "hello");
      let release!: () => void;
      const gateOpen = new Promise<void>((resolve) => (release = resolve));
      const slow = new ScriptedLlm(async () => {
        await gateOpen;
        return { text: "slow answer" };
      });
      const running = say(slow, userId, "first", first.conversationId);
      await new Promise((r) => setTimeout(r, 150));
      await expect(say(playbook({ text: "x" }), userId, "second", first.conversationId)).rejects.toMatchObject({ code: "CONFLICT" });
      release();
      expect((await running).ok).toBe(true);
    });

    it("tracks tokens, tools and latency per turn for the evals", async () => {
      const userId = await newUser();
      const llm = new ScriptedLlm(({ call }) => (call === 0 ? { calls: [{ name: "view_cart", args: {} }], usage: { promptTokens: 1000, outputTokens: 30, thoughtTokens: 5 } } : { text: "empty cart", usage: { promptTokens: 1200, outputTokens: 10 } }));
      const r = await say(llm, userId, "what's in my cart");
      expect(r.metrics).toMatchObject({ steps: 2, tool_calls: 1, prompt_tokens: 2200, output_tokens: 40, thought_tokens: 5, models: ["scripted-model", "scripted-model"] });
      expect(r.metrics.latency_ms).toBeGreaterThan(0);
    });

    it("persists the gate with the conversation", async () => {
      const userId = await newUser();
      const dish = cheapVeg();
      const r = await say(playbook({ calls: [{ name: "add_to_cart", args: { dish_id: dish.id } }] }, { calls: [{ name: "preview_order", args: {} }] }, { text: "Confirm?" }), userId, "one");
      const [c] = await db.select().from(conversations).where(eq(conversations.id, r.conversationId));
      expect(c!.gate.preview).toMatchObject({ total: dish.price, needsExtra: false });
      expect(c!.gate.yes).toBe(false);
      expect(c!.title).toBe("one");
    });
  });
});

// ------------------------------------------------------------ pure: rebuilding the history
describe("buildContents", () => {
  const row = (role: "user" | "model", kind: "user_text" | "model" | "tool_results", parts: any[]) => ({ role, kind, parts });

  it("drops a leading tool exchange and starts at a user message", () => {
    const c = buildContents([row("user", "tool_results", [{ functionResponse: { name: "x", response: {} } }]), row("model", "model", [{ text: "hm" }]), row("user", "user_text", [{ text: "hi" }])]);
    expect(c).toEqual([{ role: "user", parts: [{ text: "hi" }] }]);
  });
  it("merges consecutive turns of one role", () => {
    const c = buildContents([row("user", "user_text", [{ text: "a" }]), row("user", "user_text", [{ text: "b" }]), row("model", "model", [{ text: "c" }])]);
    expect(c).toEqual([{ role: "user", parts: [{ text: "a" }, { text: "b" }] }, { role: "model", parts: [{ text: "c" }] }]);
  });
  it("answers a function call that never got a result", () => {
    const c = buildContents([row("user", "user_text", [{ text: "go" }]), row("model", "model", [{ functionCall: { id: "7", name: "add_to_cart", args: {} } }]), row("user", "user_text", [{ text: "hello?" }])]);
    expect(c).toHaveLength(3);
    expect(c[2]!.role).toBe("user");
    expect(c[2]!.parts[0]).toMatchObject({ functionResponse: { id: "7", name: "add_to_cart", response: { error: { code: "INTERRUPTED" } } } });
    expect(c[2]!.parts[1]).toEqual({ text: "hello?" });
  });
  it("leaves a complete exchange alone", () => {
    const rows = [row("user", "user_text", [{ text: "go" }]), row("model", "model", [{ functionCall: { name: "view_cart", args: {} } }]), row("user", "tool_results", [{ functionResponse: { name: "view_cart", response: { result: {} } } }]), row("model", "model", [{ text: "done" }])];
    expect(buildContents(rows)).toHaveLength(4);
  });
});
