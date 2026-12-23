import { asc, eq } from "drizzle-orm";
import { HIGH_VALUE_THRESHOLD_INR, deliveryEtaMinutes, haversineKm, round1, travelMinutes, type VegType } from "@twiggy/shared";
import { cartItems, carts, dishes, restaurants } from "../db/schema.js";
import { sha256Hex } from "../lib/crypto.js";
import type { DbLike, UserCtx } from "./context.js";
import { judgeDish } from "./guardrails.js";

export interface QuoteItem {
  dishId: string;
  name: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  vegType: VegType;
  allergens: string[];
  prepMinutes: number;
}

export interface QuoteIssue {
  kind: "ALLERGEN_BLOCK" | "DIET_BLOCK" | "CLOSED_RESTAURANT" | "OUT_OF_AREA";
  message: string;
  dishId?: string;
}

export interface Quote {
  restaurant: { id: string; name: string; city: string; isOpen: boolean } | null;
  items: QuoteItem[];
  subtotal: number;
  total: number;
  prepMinutes: number;
  distanceKm: number;
  travelMinutes: number;
  etaMinutes: number;
  address: { line: string | null; city: string; lat: number; lng: number };
  budget: number;
  issues: QuoteIssue[];
  /** extra acknowledgement is needed above the high-value threshold or the user's budget */
  extraAckReasons: ("total_above_2000" | "over_budget")[];
  /** binds a confirmation to exactly this cart, total and delivery point */
  cartHash: string;
}

/**
 * Prices the user's current cart and RE-RUNS every guardrail against it. Used by view_cart (shows issues),
 * preview_order (refuses on issues) and place_order (refuses on issues, and on any change since preview).
 * Total equals the item subtotal: no hidden fees, so "under Rs 300" is unambiguous.
 */
export async function buildQuote(db: DbLike, ctx: UserCtx): Promise<Quote> {
  const address = { line: ctx.addressLine, city: ctx.city, lat: ctx.lat, lng: ctx.lng };
  const rows = await db
    .select({ item: cartItems, dish: dishes, restaurant: restaurants })
    .from(carts)
    .innerJoin(cartItems, eq(cartItems.cartId, carts.id))
    .innerJoin(dishes, eq(dishes.id, cartItems.dishId))
    .innerJoin(restaurants, eq(restaurants.id, dishes.restaurantId))
    .where(eq(carts.userId, ctx.userId))
    .orderBy(asc(cartItems.addedAt), asc(dishes.id));

  const base = {
    address,
    budget: ctx.budget,
    issues: [] as QuoteIssue[],
    extraAckReasons: [] as Quote["extraAckReasons"],
  };

  const first = rows[0];
  if (!first) {
    return {
      ...base, restaurant: null, items: [], subtotal: 0, total: 0, prepMinutes: 0,
      distanceKm: 0, travelMinutes: 0, etaMinutes: 0, cartHash: sha256Hex(`${ctx.userId}|empty`),
    };
  }

  const r = first.restaurant;
  const distanceKm = haversineKm(ctx.lat, ctx.lng, r.lat, r.lng);
  const items: QuoteItem[] = rows.map(({ item, dish }) => ({
    dishId: dish.id,
    name: dish.name,
    unitPrice: dish.price,
    quantity: item.quantity,
    lineTotal: dish.price * item.quantity,
    vegType: dish.vegType,
    allergens: dish.allergens,
    prepMinutes: dish.prepMinutes,
  }));

  const issues: QuoteIssue[] = [];
  if (!r.isOpen) issues.push({ kind: "CLOSED_RESTAURANT", message: `${r.name} is closed and cannot take orders.` });
  if (r.city !== ctx.city) {
    issues.push({ kind: "OUT_OF_AREA", message: `${r.name} is in ${r.city}, but your delivery address is in ${ctx.city}.` });
  }
  for (const { dish } of rows) {
    const verdict = judgeDish(ctx, dish);
    if (!verdict.ok) issues.push({ kind: verdict.kind, message: verdict.message, dishId: dish.id });
  }

  const subtotal = items.reduce((s, i) => s + i.lineTotal, 0);
  const prepMinutes = Math.max(...items.map((i) => i.prepMinutes));
  const extraAckReasons: Quote["extraAckReasons"] = [];
  if (subtotal > HIGH_VALUE_THRESHOLD_INR) extraAckReasons.push("total_above_2000");
  if (subtotal > ctx.budget) extraAckReasons.push("over_budget");

  const hashInput = JSON.stringify([
    ctx.userId,
    r.id,
    items.map((i) => [i.dishId, i.quantity, i.unitPrice]).sort(),
    subtotal,
    ctx.lat,
    ctx.lng,
  ]);

  return {
    restaurant: { id: r.id, name: r.name, city: r.city, isOpen: r.isOpen },
    items,
    subtotal,
    total: subtotal,
    prepMinutes,
    distanceKm: round1(distanceKm),
    travelMinutes: travelMinutes(distanceKm),
    etaMinutes: deliveryEtaMinutes(prepMinutes, distanceKm),
    address,
    budget: ctx.budget,
    issues,
    extraAckReasons,
    cartHash: sha256Hex(hashInput),
  };
}

export function quoteItemsView(q: Quote) {
  return q.items.map((i) => ({
    dish_id: i.dishId,
    name: i.name,
    unit_price: i.unitPrice,
    quantity: i.quantity,
    line_total: i.lineTotal,
  }));
}
