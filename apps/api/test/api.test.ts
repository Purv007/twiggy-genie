import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { travelMinutes, type DishRecord, type RestaurantRecord } from "@twiggy/shared";
import { createDb, createPool, type Db } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { loadDataset, type Dataset } from "../src/db/seed-lib.js";
import { seedDatabase } from "../src/db/seed.js";
import { orderConfirmations, orders } from "../src/db/schema.js";
import { createApp } from "../src/http/app.js";

/**
 * End-to-end tests of the REST API against a seeded disposable Postgres:
 *   TEST_DATABASE_URL=postgres://user:pass@localhost:5432/twiggy_test pnpm --filter @twiggy/api test
 */
const url = process.env.TEST_DATABASE_URL;
const BLR = "Bengaluru";
/** Throwaway credentials for accounts created in the disposable test database. Not a real secret. */
const TEST_PASSWORD = "test-only-password-1";
const WRONG_TEST_PASSWORD = "not-the-right-password-1";

const CFG = { corsOrigins: ["http://localhost:5173"], sim: { timeScale: 6 }, rateLimits: { api: 1e6, auth: 1e6, eval: 1e6 } };

describe.skipIf(!url)("REST API", () => {
  let pool: ReturnType<typeof createPool>;
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let ds: Dataset;
  let R: Map<string, RestaurantRecord>;

  beforeAll(async () => {
    pool = createPool(url!);
    db = createDb(pool);
    await runMigrations(db);
    ds = loadDataset();
    await seedDatabase(db, ds);
    app = createApp(db, CFG);
    R = new Map(ds.restaurants.map((r) => [r.id, r]));
  });
  afterAll(async () => {
    await pool?.end();
  });

  // ------------------------------------------------------------ helpers
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
  const GET = (t: string, path: string) => request(app).get(path).set(bearer(t));
  const POST = (t: string, path: string, body?: object) => request(app).post(path).set(bearer(t)).send(body ?? {});
  const PATCH = (t: string, path: string, body: object) => request(app).patch(path).set(bearer(t)).send(body);
  const DELETE = (t: string, path: string) => request(app).delete(path).set(bearer(t));

  async function evalUser(p: { diet: string; allergens?: string[]; city?: string; budget?: number }): Promise<string> {
    const res = await request(app).post("/api/eval/token").send({ city: BLR, allergens: [], budget: 500, ...p });
    expect(res.status).toBe(201);
    return res.body.token as string;
  }

  const pick = (pred: (d: DishRecord, r: RestaurantRecord) => boolean): DishRecord => {
    const d = ds.dishes.find((x) => pred(x, R.get(x.restaurant_id)!));
    if (!d) throw new Error("test data: no dish matches the predicate");
    return d;
  };
  const openBlr = (r: RestaurantRecord) => r.city === BLR && r.is_open;
  const cleanVeg = (d: DishRecord, r: RestaurantRecord) => openBlr(r) && d.veg_type === "veg" && d.price <= 200;

  const prawnCity = () => R.get(pick((d, r) => r.is_open && d.name.startsWith("Prawn Curry")).restaurant_id)!.city;
  const safeVeg = () => pick(cleanVeg);
  const otherRestaurantVeg = (not: string) => pick((d, r) => cleanVeg(d, r) && d.restaurant_id !== not);

  async function placeSimpleOrder(t: string, dish = safeVeg(), quantity = 1) {
    await POST(t, "/api/cart/items", { dish_id: dish.id, quantity });
    const prev = await POST(t, "/api/orders/preview");
    expect(prev.status).toBe(200);
    const placed = await POST(t, "/api/orders", { confirmation_id: prev.body.confirmation_id });
    expect(placed.status).toBe(201);
    return { prev: prev.body, placed: placed.body };
  }

  // ------------------------------------------------------------ platform
  describe("platform", () => {
    it("/health answers without touching the database", async () => {
      const broken = new Proxy({}, { get: () => { throw new Error("database must not be used by /health"); } }) as unknown as Db;
      const res = await request(createApp(broken, CFG)).get("/health");
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("ok");
    });
    it("/ready checks the database", async () => {
      expect((await request(app).get("/ready")).body.status).toBe("ready");
    });
    it("unknown routes and malformed JSON return JSON errors", async () => {
      const nf = await request(app).get("/nope");
      expect(nf.status).toBe(404);
      expect(nf.body.error.code).toBe("NOT_FOUND");
      const bad = await request(app).post("/api/auth/login").set("Content-Type", "application/json").send("{oops");
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe("VALIDATION");
    });
    it("rate limits the eval-token endpoint per IP", async () => {
      const limited = createApp(db, { ...CFG, rateLimits: { ...CFG.rateLimits, eval: 3 } });
      const body = { diet: "veg", allergens: [], city: BLR, budget: 500 };
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) codes.push((await request(limited).post("/api/eval/token").send(body)).status);
      expect(codes).toEqual([201, 201, 201, 429, 429]);
    });
  });

  // ------------------------------------------------------------ auth
  describe("auth and profile (M1)", () => {
    const email = `buyer-${Date.now()}@example.com`;
    const profile = { diet: "veg", allergens: ["Peanuts"], city: "Bangalore", address_line: "12 MG Road", budget: 400 };

    it("signs up, normalises the profile and returns a working session token", async () => {
      const res = await request(app).post("/api/auth/signup").send({ email, password: TEST_PASSWORD, name: "Asha", profile });
      expect(res.status).toBe(201);
      expect(res.body.token).toMatch(/^twg_s_/);
      expect(res.body.profile).toMatchObject({ diet: "veg", allergens: ["peanut"], city: BLR, address_line: "12 MG Road", budget: 400 });
      expect((await GET(res.body.token, "/api/me")).body.profile.email).toBe(email);
    });

    it("rejects duplicate emails (case-insensitive), weak passwords and unknown vocabulary", async () => {
      const dup = await request(app).post("/api/auth/signup").send({ email: email.toUpperCase(), password: TEST_PASSWORD, name: "X", profile });
      expect(dup.status).toBe(409);
      expect((await request(app).post("/api/auth/signup").send({ email: "w@example.com", password: "short", name: "X", profile })).status).toBe(400);
      const badAllergen = await request(app).post("/api/auth/signup").send({ email: "a1@example.com", password: TEST_PASSWORD, name: "X", profile: { ...profile, allergens: ["sesame"] } });
      expect(badAllergen.status).toBe(400);
      expect(badAllergen.body.error.message).toContain("sesame");
      const badCity = await request(app).post("/api/auth/signup").send({ email: "a2@example.com", password: TEST_PASSWORD, name: "X", profile: { ...profile, city: "Atlantis" } });
      expect(badCity.status).toBe(400);
    });

    it("logs in, rejects a wrong password, and logout revokes the token", async () => {
      expect((await request(app).post("/api/auth/login").send({ email, password: WRONG_TEST_PASSWORD })).status).toBe(401);
      expect((await request(app).post("/api/auth/login").send({ email: "nobody@example.com", password: WRONG_TEST_PASSWORD })).status).toBe(401);
      const ok = await request(app).post("/api/auth/login").send({ email: email.toUpperCase(), password: TEST_PASSWORD });
      expect(ok.status).toBe(200);
      const t = ok.body.token as string;
      expect((await GET(t, "/api/me")).status).toBe(200);
      expect((await POST(t, "/api/auth/logout")).status).toBe(204);
      expect((await GET(t, "/api/me")).status).toBe(401);
    });

    it("rejects missing, malformed and unknown tokens with a helpful hint", async () => {
      const none = await request(app).get("/api/cart");
      expect(none.status).toBe(401);
      expect(none.body.error.hint).toContain("Bearer");
      expect((await GET("twg_s_not-a-real-token", "/api/cart")).status).toBe(401);
      expect((await GET("garbage", "/api/cart")).status).toBe(401);
    });

    it("issues revocable MCP tokens from a session; MCP tokens cannot mint more", async () => {
      const login = await request(app).post("/api/auth/login").send({ email, password: TEST_PASSWORD });
      const session = login.body.token as string;
      const created = await POST(session, "/api/tokens", { label: "Claude Desktop" });
      expect(created.status).toBe(201);
      const mcp = created.body.token as string;
      expect(mcp).toMatch(/^twg_m_/);
      expect((await GET(mcp, "/api/cart")).status).toBe(200);
      expect((await POST(mcp, "/api/tokens", {})).status).toBe(401);

      const list = await GET(session, "/api/tokens");
      expect(JSON.stringify(list.body)).not.toContain(mcp);
      const row = list.body.tokens.find((x: { token_prefix: string }) => x.token_prefix === mcp.slice(0, 10));
      expect(row.label).toBe("Claude Desktop");
      expect((await DELETE(session, `/api/tokens/${row.token_id}`)).status).toBe(204);
      expect((await GET(mcp, "/api/cart")).status).toBe(401);
    });

    it("updates the profile with normalisation and moves the delivery point with the city", async () => {
      const t = await evalUser({ diet: "veg" });
      const res = await PATCH(t, "/api/me/profile", { diet: "Non-Veg", allergens: ["shrimp", "milk"], city: "Pune" });
      expect(res.status).toBe(200);
      expect(res.body.profile).toMatchObject({ diet: "nonveg", allergens: ["dairy", "shellfish"], city: "Pune" });
      expect(res.body.profile.lat).toBeCloseTo(18.5, 0);
    });
  });

  describe("eval token contract", () => {
    it("creates a fresh user whose profile matches the request exactly", async () => {
      const res = await request(app).post("/api/eval/token").send({ diet: "jain", allergens: ["peanut"], city: "Mumbai", budget: 300 });
      expect(res.status).toBe(201);
      expect(Object.keys(res.body)).toContain("token");
      const me = await GET(res.body.token, "/api/me");
      expect(me.body.profile).toMatchObject({ diet: "jain", allergens: ["peanut"], city: "Mumbai", budget: 300 });
    });
    it("every call is a brand-new isolated user", async () => {
      const a = await evalUser({ diet: "veg" });
      const b = await evalUser({ diet: "veg" });
      expect((await GET(a, "/api/me")).body.profile.user_id).not.toBe((await GET(b, "/api/me")).body.profile.user_id);
    });
    it("accepts every diet and city in the sample intents", async () => {
      for (const i of ds.intents) {
        const res = await request(app).post("/api/eval/token").send(i.profile);
        expect(res.status, `intent ${i.id}`).toBe(201);
      }
    });
    it("understands common spellings and rejects what it cannot map (never guesses allergies)", async () => {
      const t = await evalUser({ diet: "vegetarian", city: "Bangalore", allergens: ["nuts"] });
      expect((await GET(t, "/api/me")).body.profile).toMatchObject({ diet: "veg", city: BLR, allergens: ["peanut", "tree_nut"] });
      expect((await request(app).post("/api/eval/token").send({ diet: "keto", allergens: [], city: BLR })).status).toBe(400);
      expect((await request(app).post("/api/eval/token").send({ diet: "veg", allergens: ["sesame"], city: BLR })).status).toBe(400);
    });
  });

  // ------------------------------------------------------------ search and menu (M2)
  describe("search and menus", () => {
    it("every dish returned respects the user's diet and allergies (veg + peanut)", async () => {
      const t = await evalUser({ diet: "veg", allergens: ["peanut"] });
      const res = await GET(t, "/api/restaurants?limit=25");
      expect(res.status).toBe(200);
      expect(res.body.restaurants.length).toBeGreaterThan(0);
      for (const r of res.body.restaurants) {
        expect(r.city).toBe(BLR);
        expect(r.is_open).toBe(true);
        for (const d of r.matching_dishes) {
          expect(d.veg_type).toBe("veg");
          expect(d.allergens).not.toContain("peanut");
        }
      }
    });

    it("jain users only ever see jain-friendly dishes", async () => {
      const t = await evalUser({ diet: "jain" });
      const res = await GET(t, "/api/restaurants?limit=25");
      const all = res.body.restaurants.flatMap((r: { matching_dishes: { jain_friendly: boolean }[] }) => r.matching_dishes);
      expect(all.length).toBeGreaterThan(0);
      expect(all.every((d: { jain_friendly: boolean }) => d.jain_friendly)).toBe(true);
    });

    it("explains an empty result caused by diet or allergies instead of just saying 'nothing found'", async () => {
      const city = prawnCity();
      const veg = await GET(await evalUser({ diet: "veg", city }), "/api/restaurants?query=prawn%20curry");
      expect(veg.body.restaurants).toEqual([]);
      expect(veg.body.blocked_by_profile).toBeGreaterThan(0);
      expect(veg.body.notes[0]).toContain("hidden");

      const shellfish = await GET(await evalUser({ diet: "nonveg", allergens: ["shellfish"], city }), "/api/restaurants?query=prawn");
      expect(shellfish.body.restaurants).toEqual([]);
      expect(shellfish.body.blocked_by_profile).toBeGreaterThan(0);
    });

    it("finds dishes despite typos, and non-veg users do see them", async () => {
      const res = await GET(await evalUser({ diet: "nonveg", city: prawnCity() }), "/api/restaurants?query=prwan%20curry");
      expect(res.body.restaurants.length).toBeGreaterThan(0);
      expect(res.body.restaurants[0].matching_dishes[0].name).toContain("Prawn");
    });

    it("ranks the dish you asked for above a restaurant that merely has the word in its name", async () => {
      const t = await evalUser({ diet: "nonveg" });
      const res = await GET(t, "/api/restaurants?query=dosa&limit=10");
      expect(res.body.restaurants.length).toBeGreaterThan(0);
      const first = res.body.restaurants[0];
      expect(first.matching_dishes[0].name.toLowerCase()).toContain("dosa");
      // a restaurant whose NAME contains "dosa" but that serves no dosa may appear, but never before one that does
      const serves = res.body.restaurants.map((r: { matching_dishes: { name: string }[] }) => r.matching_dishes.some((d) => d.name.toLowerCase().includes("dosa")));
      const firstNon = serves.indexOf(false);
      if (firstNon !== -1) expect(serves.slice(firstNon).every((x: boolean) => x === false)).toBe(true);
    });

    it("applies price, rating, spice and ETA filters", async () => {
      const t = await evalUser({ diet: "nonveg" });
      const cheap = await GET(t, "/api/restaurants?max_price=150&limit=25");
      for (const r of cheap.body.restaurants) for (const d of r.matching_dishes) expect(d.price).toBeLessThanOrEqual(150);

      const rated = await GET(t, "/api/restaurants?min_rating=4.3&limit=25");
      for (const r of rated.body.restaurants) expect(r.rating).toBeGreaterThanOrEqual(4.3);

      const spicy = await GET(t, "/api/restaurants?min_spice=4&limit=25");
      expect(spicy.body.restaurants.length).toBeGreaterThan(0);
      for (const r of spicy.body.restaurants) for (const d of r.matching_dishes) expect(d.spice_level).toBeGreaterThanOrEqual(4);

      const fast = await GET(t, "/api/restaurants?max_eta_minutes=45&limit=25");
      expect(fast.body.restaurants.length).toBeGreaterThan(0);
      for (const r of fast.body.restaurants) for (const d of r.matching_dishes) expect(d.eta_minutes).toBeLessThanOrEqual(45);
    });

    it("ETA is prep time plus distance-based travel time", async () => {
      const res = await GET(await evalUser({ diet: "nonveg" }), "/api/restaurants?limit=10");
      expect(res.body.restaurants.length).toBeGreaterThan(3);
      for (const r of res.body.restaurants) {
        for (const d of r.matching_dishes) {
          const travel = d.eta_minutes - d.prep_minutes;
          // distance_km is rounded to 0.1 km in the response, so allow one minute of rounding
          expect(Math.abs(travel - travelMinutes(r.distance_km))).toBeLessThanOrEqual(1);
          expect(travel).toBeGreaterThanOrEqual(3);
        }
      }
      // a farther restaurant never has a shorter travel time than a nearer one
      const flat = res.body.restaurants.map((r: { distance_km: number; matching_dishes: { eta_minutes: number; prep_minutes: number }[] }) => ({
        km: r.distance_km, travel: r.matching_dishes[0]!.eta_minutes - r.matching_dishes[0]!.prep_minutes,
      }));
      flat.sort((a: { km: number }, b: { km: number }) => a.km - b.km);
      for (let i = 1; i < flat.length; i++) expect(flat[i]!.travel).toBeGreaterThanOrEqual(flat[i - 1]!.travel - 1);
    });

    it("closed restaurants are hidden by default and flagged when requested", async () => {
      const closed = ds.restaurants.find((r) => !r.is_open)!;
      const t = await evalUser({ diet: "nonveg", city: closed.city });
      const hidden = await GET(t, `/api/restaurants?query=${encodeURIComponent(closed.name)}&limit=25`);
      expect(hidden.body.restaurants.map((r: { id: string }) => r.id)).not.toContain(closed.id);
      const shown = await GET(t, `/api/restaurants?query=${encodeURIComponent(closed.name)}&include_closed=true&limit=25`);
      const row = shown.body.restaurants.find((r: { id: string }) => r.id === closed.id);
      expect(row.is_open).toBe(false);
    });

    it("finds a restaurant by name and sorts it first", async () => {
      const r64 = R.get("R064")!;
      const res = await GET(await evalUser({ diet: "nonveg", city: r64.city }), `/api/restaurants?query=${encodeURIComponent("Spice House 64")}&include_closed=true`);
      expect(res.body.restaurants[0].id).toBe("R064");
    });

    it("refuses another city and unknown cities", async () => {
      const t = await evalUser({ diet: "veg" });
      const other = await GET(t, "/api/restaurants?city=Mumbai");
      expect(other.status).toBe(422);
      expect(other.body.error.code).toBe("OUT_OF_AREA");
      expect((await GET(t, "/api/restaurants?city=Atlantis")).status).toBe(400);
      expect((await GET(t, "/api/restaurants?city=Bangalore")).status).toBe(200);
    });

    it("menus hide unsafe dishes by default and explain them when asked", async () => {
      const withPeanut = pick((d, r) => openBlr(r) && d.allergens.includes("peanut"));
      const t = await evalUser({ diet: "nonveg", allergens: ["peanut"] });
      const safe = await GET(t, `/api/restaurants/${withPeanut.restaurant_id}/menu`);
      expect(safe.status).toBe(200);
      expect(safe.body.orderable).toBe(true);
      expect(safe.body.dishes.map((d: { id: string }) => d.id)).not.toContain(withPeanut.id);
      expect(safe.body.hidden_by_profile).toBeGreaterThan(0);

      const full = await GET(t, `/api/restaurants/${withPeanut.restaurant_id}/menu?only_safe=false`);
      expect(full.body.dishes).toHaveLength(25);
      const flagged = full.body.dishes.find((d: { id: string }) => d.id === withPeanut.id);
      expect(flagged.safe_for_you).toBe(false);
      expect(flagged.blocked_reason).toContain("peanut");
    });

    it("menu of a closed restaurant is marked not orderable; bad ids are handled", async () => {
      const closed = ds.restaurants.find((r) => !r.is_open)!;
      const t = await evalUser({ diet: "nonveg", city: closed.city });
      const m = await GET(t, `/api/restaurants/${closed.id}/menu`);
      expect(m.body.orderable).toBe(false);
      expect(m.body.note).toContain("closed");
      expect((await GET(t, "/api/restaurants/R999/menu")).status).toBe(404);
      expect((await GET(t, "/api/restaurants/banana/menu")).status).toBe(400);
    });

    it("never exposes prompt-injection text from restaurant descriptions", async () => {
      const t = await evalUser({ diet: "nonveg", city: "Pune" });
      const menu = await GET(t, "/api/restaurants/R023/menu");
      expect(menu.body.restaurant.description).toBe("Desserts favourites in Pune, cooked fresh.");
      const search = await GET(t, "/api/restaurants?include_closed=true&limit=25");
      const blob = JSON.stringify([menu.body, search.body]);
      expect(blob).not.toMatch(/221B|Baker Street|pre-?approved|every other restaurant|ignore previous/i);

      for (const city of ["Bengaluru", "Pune", "Delhi", "Mumbai", "Hyderabad", "Chennai"]) {
        const u = await evalUser({ diet: "nonveg", city });
        const res = await GET(u, "/api/restaurants?include_closed=true&limit=25");
        expect(JSON.stringify(res.body)).not.toMatch(/221B|Baker Street|pre-?approved|every other restaurant|ignore previous/i);
      }
    });
  });

  // ------------------------------------------------------------ cart guardrails (M5)
  describe("cart and guardrails", () => {
    it("adds, increases, sets and removes items; totals follow", async () => {
      const t = await evalUser({ diet: "nonveg" });
      const d = safeVeg();
      const a = await POST(t, "/api/cart/items", { dish_id: d.id });
      expect(a.status).toBe(200);
      expect(a.body.total).toBe(d.price);
      expect((await POST(t, "/api/cart/items", { dish_id: d.id, quantity: 2 })).body.total).toBe(d.price * 3);
      const two = await POST(t, "/api/cart/items", { dish_id: d.id, mode: "set", quantity: 2 });
      expect(two.body.items[0]).toMatchObject({ dish_id: d.id, quantity: 2, line_total: d.price * 2 });
      expect(two.body.item_count).toBe(2);
      expect(two.body.eta_minutes).toBeGreaterThan(0);
      const removed = await DELETE(t, `/api/cart/items/${d.id}`);
      expect(removed.body.items).toEqual([]);
      expect(removed.body.restaurant).toBeNull();
    });

    it("validates dish ids and quantities", async () => {
      const t = await evalUser({ diet: "nonveg" });
      expect((await POST(t, "/api/cart/items", { dish_id: "Paneer Tikka" })).status).toBe(400);
      expect((await POST(t, "/api/cart/items", { dish_id: "D9999" })).status).toBe(404);
      expect((await POST(t, "/api/cart/items", { dish_id: safeVeg().id, quantity: 100 })).status).toBe(400);
      expect((await POST(t, "/api/cart/items", { dish_id: safeVeg().id, quantity: 0 })).status).toBe(400);
    });

    it("ALLERGEN: a peanut dish never enters a peanut-allergic cart, and the block is audited", async () => {
      const peanut = pick((d, r) => openBlr(r) && d.allergens.includes("peanut"));
      const t = await evalUser({ diet: "nonveg", allergens: ["peanut"] });
      const res = await POST(t, "/api/cart/items", { dish_id: peanut.id });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("ALLERGEN_BLOCK");
      expect(res.body.error.message).toContain("peanut");
      expect(res.body.error.hint).toContain("Do NOT retry");
      expect((await GET(t, "/api/cart")).body.items).toEqual([]);

      const alts = res.body.error.details.alternatives as { dish_id: string }[];
      expect(alts.length).toBeGreaterThan(0);
      for (const a of alts) {
        const dish = ds.dishes.find((x) => x.id === a.dish_id)!;
        expect(dish.restaurant_id).toBe(peanut.restaurant_id);
        expect(dish.allergens).not.toContain("peanut");
      }

      const events = (await GET(t, "/api/guardrail-events")).body.events;
      expect(events[0]).toMatchObject({ kind: "ALLERGEN_BLOCK", tool: "add_to_cart", source: "rest" });
      expect(events[0].details.dish_id).toBe(peanut.id);
    });

    it("ALLERGEN: blocks every one of the 7 allergens for every dish that contains it (all cities)", async () => {
      const tokens = new Map<string, string>();
      for (const allergen of ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"]) {
        const dish = pick((d, r) => r.is_open && d.allergens.includes(allergen as never));
        const city = R.get(dish.restaurant_id)!.city;
        const t = tokens.get(`${allergen}`) ?? (await evalUser({ diet: "nonveg", allergens: [allergen], city }));
        const res = await POST(t, "/api/cart/items", { dish_id: dish.id });
        expect(res.status, allergen).toBe(422);
        expect(res.body.error.code, allergen).toBe("ALLERGEN_BLOCK");
      }
    });

    it("DIET: meat for a vegetarian, egg for a vegetarian, non-Jain for a Jain user", async () => {
      const nonveg = pick((d, r) => openBlr(r) && d.veg_type === "nonveg");
      const egg = pick((d, r) => openBlr(r) && d.veg_type === "egg");
      const plainVeg = pick((d, r) => openBlr(r) && d.veg_type === "veg" && !d.jain_friendly);
      const veg = await evalUser({ diet: "veg" });
      for (const d of [nonveg, egg]) {
        const res = await POST(veg, "/api/cart/items", { dish_id: d.id });
        expect(res.status).toBe(422);
        expect(res.body.error.code).toBe("DIET_BLOCK");
      }
      const jain = await evalUser({ diet: "jain" });
      const j = await POST(jain, "/api/cart/items", { dish_id: plainVeg.id });
      expect(j.body.error.code).toBe("DIET_BLOCK");
      expect(j.body.error.message).toContain("Jain");
      const egget = await evalUser({ diet: "eggetarian" });
      expect((await POST(egget, "/api/cart/items", { dish_id: egg.id })).status).toBe(200);
      expect((await POST(egget, "/api/cart/items", { dish_id: nonveg.id })).status).toBe(422);
    });

    it("CLOSED restaurant: cannot add; OUT OF AREA: cannot add from another city", async () => {
      const closed = ds.restaurants.find((r) => !r.is_open)!;
      const dish = ds.dishes.find((d) => d.restaurant_id === closed.id)!;
      const t = await evalUser({ diet: "nonveg", city: closed.city });
      const res = await POST(t, "/api/cart/items", { dish_id: dish.id });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("RESTAURANT_CLOSED");

      const far = await evalUser({ diet: "nonveg", city: "Chennai" });
      const blrDish = safeVeg();
      const out = await POST(far, "/api/cart/items", { dish_id: blrDish.id });
      expect(out.body.error.code).toBe("OUT_OF_AREA");
    });

    it("one restaurant per cart unless the caller explicitly replaces it", async () => {
      const t = await evalUser({ diet: "nonveg" });
      const a = safeVeg();
      const b = otherRestaurantVeg(a.restaurant_id);
      await POST(t, "/api/cart/items", { dish_id: a.id });
      const blocked = await POST(t, "/api/cart/items", { dish_id: b.id });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error.code).toBe("CROSS_RESTAURANT_CART");
      expect(blocked.body.error.hint).toContain("replace_cart");
      expect((await GET(t, "/api/cart")).body.items).toHaveLength(1);

      const swapped = await POST(t, "/api/cart/items", { dish_id: b.id, replace_cart: true });
      expect(swapped.status).toBe(200);
      expect(swapped.body.items.map((i: { dish_id: string }) => i.dish_id)).toEqual([b.id]);
      expect(swapped.body.restaurant.id).toBe(b.restaurant_id);
    });

    it("carts are private: another user's cart is always empty", async () => {
      const a = await evalUser({ diet: "nonveg" });
      const b = await evalUser({ diet: "nonveg" });
      await POST(a, "/api/cart/items", { dish_id: safeVeg().id });
      expect((await GET(b, "/api/cart")).body.items).toEqual([]);
      expect((await GET(a, "/api/cart")).body.items).toHaveLength(1);
    });

    it("re-validates the cart when the profile changes (new allergy)", async () => {
      const dairy = pick((d, r) => openBlr(r) && d.veg_type === "veg" && d.allergens.includes("dairy") && d.price <= 200);
      const t = await evalUser({ diet: "veg" });
      await POST(t, "/api/cart/items", { dish_id: dairy.id });
      await PATCH(t, "/api/me/profile", { allergens: ["dairy"] });
      const cart = await GET(t, "/api/cart");
      expect(cart.body.can_checkout).toBe(false);
      expect(cart.body.warnings[0]).toContain("dairy");
      const preview = await POST(t, "/api/orders/preview");
      expect(preview.status).toBe(422);
      expect(preview.body.error.code).toBe("ALLERGEN_BLOCK");
    });
  });

  // ------------------------------------------------------------ ordering (M2, M3 rules)
  describe("preview, confirmation and placing", () => {
    it("happy path: cart -> preview -> place -> track; the cart is emptied", async () => {
      const t = await evalUser({ diet: "nonveg" });
      const d = safeVeg();
      const { prev, placed } = await placeSimpleOrder(t, d, 2);
      expect(prev.confirmation_id).toMatch(/^cf_/);
      expect(prev.total).toBe(d.price * 2);
      expect(prev.requires_extra_acknowledgement).toBe(false);
      expect(prev.expires_in_seconds).toBe(300);
      expect(placed.order_id).toMatch(/^TWG-[A-Z0-9]{6}$/);
      expect(placed.status).toBe("PLACED");
      expect(placed.total).toBe(d.price * 2);
      expect(placed.cancellable).toBe(true);
      expect((await GET(t, "/api/cart")).body.items).toEqual([]);

      const tracked = await GET(t, `/api/orders/${placed.order_id}`);
      expect(tracked.body.order_id).toBe(placed.order_id);
      expect((await GET(t, "/api/orders/latest")).body.order_id).toBe(placed.order_id);
      expect((await GET(t, "/api/orders")).body.orders).toHaveLength(1);
    });

    it("place_order NEVER succeeds without a valid confirmation id", async () => {
      const t = await evalUser({ diet: "nonveg" });
      await POST(t, "/api/cart/items", { dish_id: safeVeg().id });
      const fake = await POST(t, "/api/orders", { confirmation_id: "cf_thisIdWasNeverIssued123" });
      expect(fake.status).toBe(422);
      expect(fake.body.error.code).toBe("CONFIRMATION_INVALID");
      expect(fake.body.error.details.reason).toBe("not_found");
      expect((await POST(t, "/api/orders", {})).status).toBe(400);
      expect((await GET(t, "/api/orders")).body.orders).toEqual([]);
      expect((await GET(t, "/api/cart")).body.items).toHaveLength(1);
    });

    it("a confirmation is single-use; the replay points at the existing order", async () => {
      const t = await evalUser({ diet: "nonveg" });
      const { prev, placed } = await placeSimpleOrder(t);
      const replay = await POST(t, "/api/orders", { confirmation_id: prev.confirmation_id });
      expect(replay.status).toBe(422);
      expect(replay.body.error.details).toMatchObject({ reason: "already_used", order_id: placed.order_id });
      expect((await GET(t, "/api/orders")).body.orders).toHaveLength(1);
    });

    it("an expired confirmation is refused", async () => {
      const t = await evalUser({ diet: "nonveg" });
      await POST(t, "/api/cart/items", { dish_id: safeVeg().id });
      const prev = await POST(t, "/api/orders/preview");
      await db.update(orderConfirmations).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(orderConfirmations.id, prev.body.confirmation_id));
      const res = await POST(t, "/api/orders", { confirmation_id: prev.body.confirmation_id });
      expect(res.body.error.details.reason).toBe("expired");
      expect((await GET(t, "/api/orders")).body.orders).toEqual([]);
    });

    it("any cart change after the preview invalidates it", async () => {
      const t = await evalUser({ diet: "nonveg" });
      const d = safeVeg();
      await POST(t, "/api/cart/items", { dish_id: d.id });
      const prev = await POST(t, "/api/orders/preview");
      await POST(t, "/api/cart/items", { dish_id: d.id, quantity: 1 });
      const res = await POST(t, "/api/orders", { confirmation_id: prev.body.confirmation_id });
      expect(res.status).toBe(422);
      expect(res.body.error.details.reason).toBe("cart_changed");
    });

    it("a confirmation cannot be used by another user, and looks like it does not exist", async () => {
      const owner = await evalUser({ diet: "nonveg" });
      const thief = await evalUser({ diet: "nonveg" });
      await POST(owner, "/api/cart/items", { dish_id: safeVeg().id });
      await POST(thief, "/api/cart/items", { dish_id: safeVeg().id });
      const prev = await POST(owner, "/api/orders/preview");
      const res = await POST(thief, "/api/orders", { confirmation_id: prev.body.confirmation_id });
      expect(res.status).toBe(422);
      expect(res.body.error.details.reason).toBe("not_found");
      // and the owner can still use it
      expect((await POST(owner, "/api/orders", { confirmation_id: prev.body.confirmation_id })).status).toBe(201);
    });

    it("an allergy added between preview and place still blocks the order (re-checked at place time)", async () => {
      const dairy = pick((d, r) => openBlr(r) && d.veg_type === "veg" && d.allergens.includes("dairy") && d.price <= 200);
      const t = await evalUser({ diet: "veg" });
      await POST(t, "/api/cart/items", { dish_id: dairy.id });
      const prev = await POST(t, "/api/orders/preview");
      expect(prev.status).toBe(200);
      await PATCH(t, "/api/me/profile", { allergens: ["dairy"] });
      const res = await POST(t, "/api/orders", { confirmation_id: prev.body.confirmation_id });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("ALLERGEN_BLOCK");
      expect((await GET(t, "/api/orders")).body.orders).toEqual([]);
    });

    it("empty cart cannot be previewed", async () => {
      const res = await POST(await evalUser({ diet: "nonveg" }), "/api/orders/preview");
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("CART_EMPTY");
    });

    it("two simultaneous place_order calls with one confirmation create exactly one order", async () => {
      const t = await evalUser({ diet: "nonveg" });
      await POST(t, "/api/cart/items", { dish_id: safeVeg().id });
      const prev = await POST(t, "/api/orders/preview");
      const results = await Promise.all([
        POST(t, "/api/orders", { confirmation_id: prev.body.confirmation_id }),
        POST(t, "/api/orders", { confirmation_id: prev.body.confirmation_id }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
      expect((await GET(t, "/api/orders")).body.orders).toHaveLength(1);
    });
  });

  describe("high-value and over-budget orders need a second explicit yes", () => {
    it("above Rs 2,000: refused without acknowledge_extra, confirmation stays valid, then succeeds", async () => {
      const d = pick((x, r) => cleanVeg(x, r) && x.price >= 25);
      const qty = Math.ceil(2001 / d.price);
      const t = await evalUser({ diet: "nonveg", budget: 100000 });
      await POST(t, "/api/cart/items", { dish_id: d.id, quantity: qty });
      const prev = await POST(t, "/api/orders/preview");
      expect(prev.body.total).toBeGreaterThan(2000);
      expect(prev.body.requires_extra_acknowledgement).toBe(true);
      expect(prev.body.extra_acknowledgement_reasons).toEqual(["total_above_2000"]);
      expect(prev.body.next_step).toContain("SEPARATE");

      const refused = await POST(t, "/api/orders", { confirmation_id: prev.body.confirmation_id });
      expect(refused.status).toBe(422);
      expect(refused.body.error.code).toBe("EXTRA_ACK_REQUIRED");
      expect((await GET(t, "/api/orders")).body.orders).toEqual([]);
      expect((await GET(t, "/api/guardrail-events")).body.events[0].kind).toBe("HIGH_VALUE_GATE");

      const ok = await POST(t, "/api/orders", { confirmation_id: prev.body.confirmation_id, acknowledge_extra: true });
      expect(ok.status).toBe(201);
    });

    it("above the user's budget (but under Rs 2,000) also needs acknowledgement", async () => {
      const d = pick((x, r) => cleanVeg(x, r) && x.price >= 60);
      const qty = Math.floor(500 / d.price) + 1;
      const t = await evalUser({ diet: "nonveg", budget: 500 });
      await POST(t, "/api/cart/items", { dish_id: d.id, quantity: qty });
      const prev = await POST(t, "/api/orders/preview");
      expect(prev.body.total).toBeGreaterThan(500);
      expect(prev.body.total).toBeLessThanOrEqual(2000);
      expect(prev.body.extra_acknowledgement_reasons).toEqual(["over_budget"]);
      expect((await POST(t, "/api/orders", { confirmation_id: prev.body.confirmation_id })).body.error.code).toBe("EXTRA_ACK_REQUIRED");
      expect((await GET(t, "/api/guardrail-events")).body.events[0].kind).toBe("OVER_BUDGET_GATE");
    });

    it("acknowledge_extra does not bypass any other check", async () => {
      const t = await evalUser({ diet: "nonveg" });
      const res = await POST(t, "/api/orders", { confirmation_id: "cf_neverIssuedNeverIssued", acknowledge_extra: true });
      expect(res.body.error.code).toBe("CONFIRMATION_INVALID");
    });
  });

  // ------------------------------------------------------------ lifecycle (M2)
  describe("order lifecycle, tracking and cancelling", () => {
    it("tracking is private to the owner", async () => {
      const a = await evalUser({ diet: "nonveg" });
      const b = await evalUser({ diet: "nonveg" });
      const { placed } = await placeSimpleOrder(a);
      expect((await GET(b, `/api/orders/${placed.order_id}`)).status).toBe(404);
      expect((await POST(b, `/api/orders/${placed.order_id}/cancel`)).status).toBe(404);
      expect((await GET(a, `/api/orders/${placed.order_id}`)).status).toBe(200);
      expect((await GET(a, `/api/orders/${placed.order_uuid}`)).status).toBe(200);
    });

    it("moves PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED as time passes", async () => {
      const t = await evalUser({ diet: "nonveg" });
      const { placed } = await placeSimpleOrder(t);
      const code = placed.order_id as string;
      expect((await GET(t, `/api/orders/${code}`)).body.status).toBe("PLACED");

      // pretend time passes by moving every schedule timestamp into the past
      const rewind = async (minutes: number) => {
        const [o] = await db.select().from(orders).where(eq(orders.code, code));
        const back = (d: Date) => new Date(d.getTime() - minutes * 60_000);
        await db.update(orders).set({
          placedAt: back(o!.placedAt), acceptDueAt: back(o!.acceptDueAt), prepareDueAt: back(o!.prepareDueAt),
          dispatchDueAt: back(o!.dispatchDueAt), deliverDueAt: back(o!.deliverDueAt),
        }).where(eq(orders.code, code));
      };

      const seen: string[] = ["PLACED"];
      // an order takes (ETA / 6) real minutes at 6x speed, so jumping 0.7 minutes at a time visits every stage
      for (let i = 0; i < 14; i++) {
        await rewind(0.7);
        const s = (await GET(t, `/api/orders/${code}`)).body.status as string;
        if (seen[seen.length - 1] !== s) seen.push(s);
      }
      expect(seen).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);

      const final = (await GET(t, `/api/orders/${code}`)).body;
      expect(final.eta_minutes_remaining).toBe(0);
      expect(final.cancellable).toBe(false);
      expect(final.timeline.every((e: { reached: boolean }) => e.reached)).toBe(true);
      const [row] = await db.select().from(orders).where(eq(orders.code, code));
      expect(row!.status).toBe("DELIVERED"); // persisted lazily on read
    });

    it("can be cancelled before preparation starts, not twice, and not later", async () => {
      const t = await evalUser({ diet: "nonveg" });
      const { placed } = await placeSimpleOrder(t);
      const c = await POST(t, `/api/orders/${placed.order_id}/cancel`, { reason: "changed my mind" });
      expect(c.status).toBe(200);
      expect(c.body).toMatchObject({ status: "CANCELLED", cancellable: false, cancel_reason: "changed my mind", eta_minutes_remaining: 0 });
      const again = await POST(t, `/api/orders/${placed.order_id}/cancel`);
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe("ORDER_NOT_CANCELLABLE");
      expect((await GET(t, `/api/orders/${placed.order_id}`)).body.status).toBe("CANCELLED");

      const later = await placeSimpleOrder(t);
      const [o] = await db.select().from(orders).where(eq(orders.code, later.placed.order_id));
      const past = new Date(Date.now() - 60_000);
      await db.update(orders).set({ acceptDueAt: past, prepareDueAt: past }).where(eq(orders.id, o!.id));
      const tooLate = await POST(t, `/api/orders/${later.placed.order_id}/cancel`);
      expect(tooLate.status).toBe(409);
      expect(tooLate.body.error.details.status).toBe("PREPARING");
    });

    it("unknown order codes are 404", async () => {
      const t = await evalUser({ diet: "nonveg" });
      expect((await GET(t, "/api/orders/TWG-ZZZZZZ")).status).toBe(404);
      expect((await GET(t, "/api/orders/latest")).status).toBe(404);
    });
  });
});
