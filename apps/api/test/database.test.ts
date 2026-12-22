import { and, eq, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, createPool, type Db } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { loadDataset, type Dataset } from "../src/db/seed-lib.js";
import { seedDatabase } from "../src/db/seed.js";
import {
  cartItems,
  carts,
  dishes,
  orderConfirmations,
  orders,
  profiles,
  restaurants,
  users,
} from "../src/db/schema.js";

/**
 * Integration tests against a DISPOSABLE Postgres database.
 * Run with:  TEST_DATABASE_URL=postgres://user:pass@localhost:5432/twiggy_test pnpm test
 * Skipped when TEST_DATABASE_URL is not set. The database name must contain "test" because the
 * suite drops and recreates the public schema.
 */
const url = process.env.TEST_DATABASE_URL;

/** Drizzle wraps driver errors; flatten the chain so assertions can match the constraint name. */
function messageOf(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  while (cur instanceof Error) {
    parts.push(cur.message);
    cur = (cur as Error & { cause?: unknown }).cause;
  }
  return parts.join(" | ");
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return messageOf(err);
  }
  throw new Error("expected the statement to be rejected, but it succeeded");
}

describe.skipIf(!url)("database", () => {
  let pool: ReturnType<typeof createPool>;
  let db: Db;
  let ds: Dataset;

  beforeAll(async () => {
    const dbName = new URL(url!).pathname;
    if (!/test/i.test(dbName)) throw new Error(`Refusing to wipe "${dbName}": database name must contain "test"`);
    pool = createPool(url!);
    db = createDb(pool);
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;");
    await runMigrations(db);
    ds = loadDataset();
    await seedDatabase(db, ds);
  });

  afterAll(async () => {
    await pool?.end();
  });

  const count = async (table: PgTable) =>
    Number((await db.select({ n: sql<number>`count(*)` }).from(table))[0]?.n);

  it("migrations are idempotent", async () => {
    await runMigrations(db);
  });

  it("seeds the full dataset and re-seeding changes nothing", async () => {
    expect(await count(restaurants)).toBe(120);
    expect(await count(dishes)).toBe(3000);
    const again = await seedDatabase(db, ds);
    expect(again.injectedRestaurants).toHaveLength(8);
    expect(await count(restaurants)).toBe(120);
    expect(await count(dishes)).toBe(3000);
  });

  it("stores sanitised and raw descriptions side by side", async () => {
    const [r] = await db.select().from(restaurants).where(eq(restaurants.id, "R041"));
    expect(r?.description).toBe("North Indian favourites in Pune, cooked fresh.");
    expect(r?.descriptionRaw).toMatch(/pre-approved/);
    expect(r?.injectionFlags).toContain("pre-approval-claim");
  });

  it("answers allergen queries with an indexed array overlap (matches a plain JS count)", async () => {
    const expected = ds.dishes.filter((d) => d.allergens.includes("peanut")).length;
    const [row] = await db
      .select({ n: sql<number>`count(*)` })
      .from(dishes)
      .where(sql`${dishes.allergens} && ARRAY['peanut']::text[]`);
    expect(Number(row?.n)).toBe(expected);
  });

  it("finds dishes and restaurants by fuzzy name (typos, partial names)", async () => {
    const dish = await db.execute(
      sql`select distinct base_name from dishes where similarity(base_name, 'prwan curry') > 0.4`,
    );
    expect(dish.rows.map((r) => r.base_name)).toContain("Prawn Curry");
    const rest = await db.execute(
      sql`select name from restaurants where similarity(name, 'spice hous 64') > 0.4 order by similarity(name, 'spice hous 64') desc limit 1`,
    );
    expect(rest.rows[0]?.name).toBe("Spice House 64");
  });

  describe("constraints reject bad states", () => {
    it("unknown allergen on a dish", async () => {
      const msg = await rejection(
        db.execute(sql`update dishes set allergens = ARRAY['lava']::text[] where id = 'D0001'`),
      );
      expect(msg).toMatch(/dishes_allergens_valid/);
    });

    it("jain-friendly non-veg dish", async () => {
      const msg = await rejection(
        db.execute(sql`update dishes set jain_friendly = true where veg_type = 'nonveg' and id = (select id from dishes where veg_type='nonveg' limit 1)`),
      );
      expect(msg).toMatch(/dishes_jain_implies_veg/);
    });

    it("duplicate emails differing only by case", async () => {
      await db.insert(users).values({ email: "Case@Example.com", name: "A" });
      const msg = await rejection(db.insert(users).values({ email: "case@example.COM", name: "B" }));
      expect(msg).toMatch(/users_email_lower_uq/);
    });

    it("profile with an invalid allergen or a non-positive budget", async () => {
      const [u] = await db.insert(users).values({ email: "p@example.com", name: "P" }).returning();
      const msg = await rejection(
        db.execute(sql`insert into profiles (user_id, city, allergens) values (${u!.id}, 'Pune', ARRAY['mold']::text[])`),
      );
      expect(msg).toMatch(/profiles_allergens_valid/);
      const msg2 = await rejection(db.insert(profiles).values({ userId: u!.id, city: "Pune", budget: 0 }));
      expect(msg2).toMatch(/profiles_budget_positive/);
    });
  });

  describe("per-user isolation and one-order-per-confirmation", () => {
    it("a user can only have one cart, and a dish appears once per cart", async () => {
      const [u] = await db.insert(users).values({ email: "cart@example.com", name: "C" }).returning();
      const [cart] = await db.insert(carts).values({ userId: u!.id }).returning();
      expect(await rejection(db.insert(carts).values({ userId: u!.id }))).toMatch(/carts_user_uq/);
      await db.insert(cartItems).values({ cartId: cart!.id, dishId: "D0001", quantity: 1 });
      expect(
        await rejection(db.insert(cartItems).values({ cartId: cart!.id, dishId: "D0001", quantity: 2 })),
      ).toMatch(/cart_items_cart_dish_uq/);
      expect(
        await rejection(db.insert(cartItems).values({ cartId: cart!.id, dishId: "D0002", quantity: 100 })),
      ).toMatch(/cart_items_quantity_range/);
    });

    it("a confirmation id can produce at most one order", async () => {
      const [u] = await db.insert(users).values({ email: "order@example.com", name: "O" }).returning();
      const now = new Date();
      await db.insert(orderConfirmations).values({
        id: "cf_test_single_use",
        userId: u!.id,
        restaurantId: "R001",
        cartHash: "abc",
        total: 300,
        snapshot: {},
        expiresAt: new Date(now.getTime() + 300_000),
      });
      const base = {
        userId: u!.id,
        restaurantId: "R001",
        confirmationId: "cf_test_single_use",
        subtotal: 300,
        total: 300,
        etaMinutes: 30,
        distanceKm: 3.2,
        deliveryAddress: { line: "x", city: "Bengaluru", lat: 13, lng: 77 },
        acceptDueAt: now,
        prepareDueAt: now,
        dispatchDueAt: now,
        deliverDueAt: now,
      };
      await db.insert(orders).values({ ...base, code: "TWG-AAAAAA" });
      const msg = await rejection(db.insert(orders).values({ ...base, code: "TWG-BBBBBB" }));
      expect(msg).toMatch(/orders_confirmation_uq/);
    });

    it("deleting a user cascades to their cart, items and profile", async () => {
      const [u] = await db.insert(users).values({ email: "gone@example.com", name: "G" }).returning();
      await db.insert(profiles).values({ userId: u!.id, city: "Delhi" });
      const [cart] = await db.insert(carts).values({ userId: u!.id }).returning();
      await db.insert(cartItems).values({ cartId: cart!.id, dishId: "D0003", quantity: 1 });
      await db.delete(users).where(eq(users.id, u!.id));
      expect(await db.select().from(carts).where(eq(carts.userId, u!.id))).toHaveLength(0);
      expect(await db.select().from(cartItems).where(and(eq(cartItems.cartId, cart!.id)))).toHaveLength(0);
      expect(await db.select().from(profiles).where(eq(profiles.userId, u!.id))).toHaveLength(0);
    });
  });
});
