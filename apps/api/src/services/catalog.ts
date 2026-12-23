import { and, asc, eq, gte, ilike, lte, or, sql, type SQL } from "drizzle-orm";
import { deliveryEtaMinutes, haversineKm, normalizeCity, round1, type VegType } from "@twiggy/shared";
import type { Db } from "../db/client.js";
import { dishes, restaurants } from "../db/schema.js";
import { AppError } from "../errors.js";
import { allergenArray, dietPredicate, escapeLike } from "../lib/sql.js";
import type { GetMenuInput, SearchRestaurantsInput } from "../schemas.js";
import { loadUserCtx, type UserCtx } from "./context.js";
import { judgeDish } from "./guardrails.js";

type DishRow = typeof dishes.$inferSelect;
type RestaurantRow = typeof restaurants.$inferSelect;

export interface DishView {
  id: string;
  name: string;
  price: number;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  /** prep time + travel time to this user */
  eta_minutes: number;
  rating: number;
}

export interface RestaurantView {
  id: string;
  name: string;
  cuisine: string;
  city: string;
  rating: number;
  price_band: number;
  is_open: boolean;
  open_hours: string;
  distance_km: number;
  /** sanitised: never contains instructions found in the raw dataset text */
  description: string;
}

const DISHES_PER_RESTAURANT = 3;

export function toDishView(d: DishRow, distanceKm: number): DishView {
  return {
    id: d.id,
    name: d.name,
    price: d.price,
    veg_type: d.vegType,
    jain_friendly: d.jainFriendly,
    spice_level: d.spiceLevel,
    allergens: d.allergens,
    prep_minutes: d.prepMinutes,
    eta_minutes: deliveryEtaMinutes(d.prepMinutes, distanceKm),
    rating: d.rating,
  };
}

export function toRestaurantView(r: RestaurantRow, ctx: UserCtx): RestaurantView {
  return {
    id: r.id,
    name: r.name,
    cuisine: r.cuisine,
    city: r.city,
    rating: r.rating,
    price_band: r.priceBand,
    is_open: r.isOpen,
    open_hours: r.openHours,
    distance_km: round1(haversineKm(ctx.lat, ctx.lng, r.lat, r.lng)),
    description: r.description,
  };
}

function textMatch(q: string): SQL {
  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  const perToken = tokens.map((t) => {
    const pattern = `%${escapeLike(t)}%`;
    return or(ilike(dishes.baseName, pattern), ilike(restaurants.cuisine, pattern), ilike(restaurants.name, pattern))!;
  });
  return or(
    and(...perToken),
    sql`similarity(${dishes.baseName}, ${q}) > 0.4`,
    sql`similarity(${restaurants.name}, ${q}) > 0.4`,
  )!;
}

function filters(input: SearchRestaurantsInput, ctx: UserCtx, city: string, applyProfile: boolean): SQL[] {
  const c: (SQL | undefined)[] = [eq(restaurants.city, city)];
  if (!input.include_closed) c.push(eq(restaurants.isOpen, true));
  if (input.cuisine) c.push(ilike(restaurants.cuisine, `%${escapeLike(input.cuisine)}%`));
  if (input.min_rating !== undefined) c.push(gte(restaurants.rating, input.min_rating));
  if (input.max_price !== undefined) c.push(lte(dishes.price, input.max_price));
  if (input.min_spice !== undefined) c.push(gte(dishes.spiceLevel, input.min_spice));
  if (input.max_spice !== undefined) c.push(lte(dishes.spiceLevel, input.max_spice));
  if (input.veg_only) c.push(eq(dishes.vegType, "veg"));
  if (input.query) c.push(textMatch(input.query));
  if (applyProfile) {
    // the user's diet and allergies are ALWAYS applied: search can never surface a dish they cannot eat
    c.push(dietPredicate(ctx.diet));
    if (ctx.allergens.length > 0) c.push(sql`NOT (${dishes.allergens} && ${allergenArray(ctx.allergens)})`);
  }
  return c.filter((x): x is SQL => x !== undefined);
}

export async function searchRestaurants(db: Db, userId: string, input: SearchRestaurantsInput) {
  const ctx = await loadUserCtx(db, userId);

  let city = ctx.city;
  if (input.city) {
    const requested = normalizeCity(input.city);
    if (!requested) throw new AppError("VALIDATION", `We do not deliver in "${input.city}".`);
    if (requested !== ctx.city) {
      throw new AppError("OUT_OF_AREA", `Your delivery address is in ${ctx.city}, so you cannot order from ${requested}.`, {
        hint: `Search in ${ctx.city}, or ask the user to change their city in their profile first.`,
      });
    }
    city = requested;
  }

  const rows = await db
    .select({ dish: dishes, restaurant: restaurants })
    .from(dishes)
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(and(...filters(input, ctx, city, true)))
    .orderBy(asc(restaurants.id), asc(dishes.id));

  const groups = new Map<string, { restaurant: RestaurantRow; distance: number; dishes: DishView[] }>();
  for (const { dish, restaurant } of rows) {
    let g = groups.get(restaurant.id);
    if (!g) {
      g = { restaurant, distance: haversineKm(ctx.lat, ctx.lng, restaurant.lat, restaurant.lng), dishes: [] };
      groups.set(restaurant.id, g);
    }
    const view = toDishView(dish, g.distance);
    if (input.max_eta_minutes !== undefined && view.eta_minutes > input.max_eta_minutes) continue;
    g.dishes.push(view);
  }

  // How well a dish NAME matches the query: the share of query words it contains (1 = all of them).
  const tokens = (input.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const dishScore = (name: string) =>
    tokens.length === 0 ? 0 : tokens.filter((t) => name.toLowerCase().includes(t)).length / tokens.length;

  const matched = [...groups.values()].filter((g) => g.dishes.length > 0);
  for (const g of matched) {
    // the dishes the user actually asked for come first, then the best rated, then the cheapest
    g.dishes.sort((a, b) => dishScore(b.name) - dishScore(a.name) || b.rating - a.rating || a.price - b.price);
  }

  const best = (g: (typeof matched)[number]) => ({
    eta: Math.min(...g.dishes.map((d) => d.eta_minutes)),
    price: Math.min(...g.dishes.map((d) => d.price)),
    // tier 0: serves a dish that matches every word; tier 1: only the restaurant name matches; tier 2: fuzzy
    tier:
      tokens.length === 0
        ? 0
        : g.dishes.some((d) => dishScore(d.name) === 1)
          ? 0
          : tokens.every((t) => g.restaurant.name.toLowerCase().includes(t))
            ? 1
            : 2,
  });
  matched.sort((a, b) => {
    const A = best(a);
    const B = best(b);
    switch (input.sort_by) {
      case "eta":
        return A.eta - B.eta || b.restaurant.rating - a.restaurant.rating;
      case "price":
        return A.price - B.price || b.restaurant.rating - a.restaurant.rating;
      case "rating":
        return b.restaurant.rating - a.restaurant.rating || A.eta - B.eta;
      default:
        return A.tier - B.tier || b.restaurant.rating - a.restaurant.rating || A.eta - B.eta;
    }
  });

  const restaurantsOut = matched.slice(0, input.limit).map((g) => ({
    ...toRestaurantView(g.restaurant, ctx),
    matching_dishes: g.dishes.slice(0, DISHES_PER_RESTAURANT),
    matching_dish_count: g.dishes.length,
  }));

  const notes: string[] = [];
  let blockedByProfile = 0;
  if (matched.length === 0) {
    // explain empty results: would anything match if the user's diet and allergies were ignored?
    const [unfiltered] = await db
      .select({ n: sql<number>`count(*)` })
      .from(dishes)
      .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
      .where(and(...filters(input, ctx, city, false)));
    blockedByProfile = Number(unfiltered?.n ?? 0);
    notes.push(
      blockedByProfile > 0
        ? `${blockedByProfile} matching dish(es) exist but are hidden because they do not fit the user's ${ctx.diet} diet${ctx.allergens.length ? ` or allergies (${ctx.allergens.join(", ")})` : ""}. Offer a safe alternative instead.`
        : "No dishes matched. Try a broader query, a higher max_price or max_eta_minutes, or include fewer filters.",
    );
  }

  return {
    city,
    delivering_to: { address_line: ctx.addressLine, city: ctx.city },
    total_matching_restaurants: matched.length,
    returned: restaurantsOut.length,
    restaurants: restaurantsOut,
    blocked_by_profile: blockedByProfile,
    notes,
  };
}

export async function getMenu(db: Db, userId: string, input: GetMenuInput) {
  const ctx = await loadUserCtx(db, userId);
  const [restaurant] = await db.select().from(restaurants).where(eq(restaurants.id, input.restaurant_id));
  if (!restaurant) {
    throw new AppError("NOT_FOUND", `No restaurant with id ${input.restaurant_id}.`, {
      hint: "Use an id from search_restaurants.",
    });
  }
  const view = toRestaurantView(restaurant, ctx);
  const rows = await db
    .select()
    .from(dishes)
    .where(eq(dishes.restaurantId, restaurant.id))
    .orderBy(asc(dishes.baseName), asc(dishes.price));

  let hidden = 0;
  const out: (DishView & { safe_for_you: boolean; blocked_reason?: string })[] = [];
  for (const d of rows) {
    const verdict = judgeDish(ctx, d);
    if (!verdict.ok && input.only_safe) {
      hidden++;
      continue;
    }
    out.push({
      ...toDishView(d, view.distance_km),
      safe_for_you: verdict.ok,
      ...(verdict.ok ? {} : { blocked_reason: verdict.message }),
    });
  }

  const outOfArea = restaurant.city !== ctx.city;
  return {
    restaurant: view,
    orderable: restaurant.isOpen && !outOfArea,
    ...(restaurant.isOpen ? {} : { note: "This restaurant is closed and cannot take orders." }),
    ...(outOfArea ? { note: `This restaurant is in ${restaurant.city}; your delivery address is in ${ctx.city}.` } : {}),
    hidden_by_profile: hidden,
    dishes: out,
  };
}
