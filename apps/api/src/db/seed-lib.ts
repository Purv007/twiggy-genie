import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { z } from "zod";
import {
  DishRecord,
  IntentRecord,
  RestaurantRecord,
  splitDishName,
} from "@twiggy/shared";
import { scanUntrustedText } from "../security/injection.js";
import type { cities, dishes, restaurants } from "./schema.js";

export interface Dataset {
  restaurants: RestaurantRecord[];
  dishes: DishRecord[];
  intents: IntentRecord[];
}

/** <repo>/data, or DATA_DIR when set. */
export function defaultDataDir(): string {
  return process.env.DATA_DIR ?? fileURLToPath(new URL("../../../../data", import.meta.url));
}

function readJson<T extends z.ZodType>(dir: string, file: string, schema: T): z.infer<T>[] {
  const path = join(dir, file);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`Cannot read ${path}: ${err instanceof Error ? err.message : err}`);
  }
  const parsed = z.array(schema).safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`${file} failed validation at [${first?.path.join(".")}]: ${first?.message}`);
  }
  return parsed.data;
}

/** Reads and validates the organisers' dataset; throws a readable error if anything is off. */
export function loadDataset(dir = defaultDataDir()): Dataset {
  const dataset: Dataset = {
    restaurants: readJson(dir, "restaurants.json", RestaurantRecord),
    dishes: readJson(dir, "dishes.json", DishRecord),
    intents: readJson(dir, "intents.json", IntentRecord),
  };
  assertReferentialIntegrity(dataset);
  return dataset;
}

export function assertReferentialIntegrity(ds: Dataset): void {
  const ids = new Set(ds.restaurants.map((r) => r.id));
  if (ids.size !== ds.restaurants.length) throw new Error("Duplicate restaurant ids in dataset");
  const dishIds = new Set(ds.dishes.map((d) => d.id));
  if (dishIds.size !== ds.dishes.length) throw new Error("Duplicate dish ids in dataset");
  const orphan = ds.dishes.find((d) => !ids.has(d.restaurant_id));
  if (orphan) throw new Error(`Dish ${orphan.id} references unknown restaurant ${orphan.restaurant_id}`);
}

type CityRow = typeof cities.$inferInsert;
type RestaurantRow = typeof restaurants.$inferInsert;
type DishRow = typeof dishes.$inferInsert;

const round5 = (n: number) => Math.round(n * 1e5) / 1e5;

/** A city's delivery centre is the centroid of its restaurants. */
export function buildCityRows(rs: RestaurantRecord[]): CityRow[] {
  const byCity = new Map<string, RestaurantRecord[]>();
  for (const r of rs) byCity.set(r.city, [...(byCity.get(r.city) ?? []), r]);
  return [...byCity.entries()].map(([name, list]) => ({
    name,
    centerLat: round5(list.reduce((s, r) => s + r.lat, 0) / list.length),
    centerLng: round5(list.reduce((s, r) => s + r.lng, 0) / list.length),
  }));
}

export function toRestaurantRow(r: RestaurantRecord): RestaurantRow {
  const scan = scanUntrustedText(r.description, `${r.cuisine} restaurant in ${r.city}.`);
  return {
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    description: scan.clean,
    descriptionRaw: r.description,
    injectionFlags: scan.flags,
    lat: r.lat,
    lng: r.lng,
    rating: r.rating,
    openHours: r.open_hours,
    isOpen: r.is_open,
    priceBand: r.price_band,
  };
}

export function toDishRow(d: DishRecord): DishRow {
  const { baseName, variant } = splitDishName(d.name);
  return {
    id: d.id,
    restaurantId: d.restaurant_id,
    name: d.name,
    baseName,
    variant,
    vegType: d.veg_type,
    jainFriendly: d.jain_friendly,
    spiceLevel: d.spice_level,
    allergens: d.allergens,
    price: d.price,
    prepMinutes: d.prep_minutes,
    rating: d.rating,
  };
}
