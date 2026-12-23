import { eq } from "drizzle-orm";
import type { Allergen, Diet } from "@twiggy/shared";
import { AppError } from "../errors.js";
import type { Db } from "../db/client.js";
import { cities, profiles, users } from "../db/schema.js";

/** A Db or an open transaction: services run inside either. */
export type DbLike = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Who is calling and through which door. `source` goes into the guardrail audit log. */
export interface Actor {
  userId: string;
  source: "rest" | "mcp" | "genie";
}

/** Everything the guardrails and ETA maths need to know about the user. */
export interface UserCtx {
  userId: string;
  name: string;
  email: string;
  diet: Diet;
  allergens: Allergen[];
  city: string;
  addressLine: string | null;
  lat: number;
  lng: number;
  budget: number;
}

export async function loadUserCtx(db: DbLike, userId: string): Promise<UserCtx> {
  const [row] = await db
    .select({
      name: users.name,
      email: users.email,
      diet: profiles.diet,
      allergens: profiles.allergens,
      city: profiles.city,
      addressLine: profiles.addressLine,
      lat: profiles.lat,
      lng: profiles.lng,
      budget: profiles.budget,
      centerLat: cities.centerLat,
      centerLng: cities.centerLng,
    })
    .from(users)
    .innerJoin(profiles, eq(profiles.userId, users.id))
    .innerJoin(cities, eq(cities.name, profiles.city))
    .where(eq(users.id, userId));
  if (!row) throw new AppError("UNAUTHENTICATED", "Account not found.");
  return {
    userId,
    name: row.name,
    email: row.email,
    diet: row.diet,
    allergens: row.allergens as Allergen[],
    city: row.city,
    addressLine: row.addressLine,
    // no pinned location yet: deliver to the city centre
    lat: row.lat ?? row.centerLat,
    lng: row.lng ?? row.centerLng,
    budget: row.budget,
  };
}
