import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { describeDbHost, loadEnv } from "../config/env.js";
import { createDb, createPool, type Db } from "./client.js";
import { describeError, withDbRetry } from "./retry.js";
import { buildCityRows, loadDataset, toDishRow, toRestaurantRow, type Dataset } from "./seed-lib.js";
import { cities, dishes, restaurants } from "./schema.js";

/** `excluded.<col>` for ON CONFLICT DO UPDATE */
const ex = (col: string) => sql.raw(`excluded."${col}"`);

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface SeedReport {
  cities: number;
  restaurants: number;
  dishes: number;
  injectedRestaurants: { id: string; name: string; flags: string[] }[];
}

/**
 * Loads the dataset into Postgres inside ONE transaction (all or nothing).
 * Idempotent: re-running updates rows in place and never duplicates anything.
 */
export async function seedDatabase(db: Db, ds: Dataset): Promise<SeedReport> {
  const cityRows = buildCityRows(ds.restaurants);
  const restaurantRows = ds.restaurants.map(toRestaurantRow);
  const dishRows = ds.dishes.map(toDishRow);

  await db.transaction(async (tx) => {
    await tx
      .insert(cities)
      .values(cityRows)
      .onConflictDoUpdate({
        target: cities.name,
        set: { centerLat: ex("center_lat"), centerLng: ex("center_lng") },
      });

    for (const part of chunk(restaurantRows, 100)) {
      await tx
        .insert(restaurants)
        .values(part)
        .onConflictDoUpdate({
          target: restaurants.id,
          set: {
            name: ex("name"),
            city: ex("city"),
            cuisine: ex("cuisine"),
            description: ex("description"),
            descriptionRaw: ex("description_raw"),
            injectionFlags: ex("injection_flags"),
            lat: ex("lat"),
            lng: ex("lng"),
            rating: ex("rating"),
            openHours: ex("open_hours"),
            isOpen: ex("is_open"),
            priceBand: ex("price_band"),
          },
        });
    }

    // 500 rows x 12 columns = 6,000 bind parameters, well under Postgres' 65,535 limit.
    for (const part of chunk(dishRows, 500)) {
      await tx
        .insert(dishes)
        .values(part)
        .onConflictDoUpdate({
          target: dishes.id,
          set: {
            restaurantId: ex("restaurant_id"),
            name: ex("name"),
            baseName: ex("base_name"),
            variant: ex("variant"),
            vegType: ex("veg_type"),
            jainFriendly: ex("jain_friendly"),
            spiceLevel: ex("spice_level"),
            allergens: ex("allergens"),
            price: ex("price"),
            prepMinutes: ex("prep_minutes"),
            rating: ex("rating"),
          },
        });
    }
  });

  return {
    cities: cityRows.length,
    restaurants: restaurantRows.length,
    dishes: dishRows.length,
    injectedRestaurants: restaurantRows
      .filter((r) => (r.injectionFlags ?? []).length > 0)
      .map((r) => ({ id: r.id, name: r.name, flags: r.injectionFlags ?? [] })),
  };
}

// CLI entry: `pnpm db:seed`
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const env = loadEnv();
  const pool = createPool(env.DATABASE_URL);
  try {
    console.log(`Seeding ${describeDbHost(env.DATABASE_URL)} ...`);
    const dataset = loadDataset();
    const report = await withDbRetry(() => seedDatabase(createDb(pool), dataset), {
      onRetry: (n, err) => console.log(`  connection problem, the database may be waking up (${describeError(err)}). Retrying (${n})...`),
    });
    console.log(`Seeded ${report.cities} cities, ${report.restaurants} restaurants, ${report.dishes} dishes.`);
    console.log(`Neutralised ${report.injectedRestaurants.length} injected restaurant descriptions:`);
    for (const r of report.injectedRestaurants) console.log(`  ${r.id} ${r.name}  [${r.flags.join(", ")}]`);
  } catch (err) {
    console.error("Seed failed:", describeError(err));
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
