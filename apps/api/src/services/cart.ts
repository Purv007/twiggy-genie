import { and, asc, eq, ne } from "drizzle-orm";
import { MAX_QUANTITY_PER_ITEM } from "@twiggy/shared";
import type { Db } from "../db/client.js";
import { cartItems, carts, dishes, restaurants } from "../db/schema.js";
import { AppError } from "../errors.js";
import type { AddToCartInput } from "../schemas.js";
import { loadUserCtx, type Actor, type DbLike, type UserCtx } from "./context.js";
import { judgeDish, recordGuardrail } from "./guardrails.js";
import { buildQuote, quoteItemsView } from "./quote.js";

/** What the user can see: items, totals, ETA and anything that would stop checkout. */
export async function viewCart(db: DbLike, userId: string) {
  const ctx = await loadUserCtx(db, userId);
  return cartView(db, ctx);
}

async function cartView(db: DbLike, ctx: UserCtx) {
  const q = await buildQuote(db, ctx);
  const warnings: string[] = q.issues.map((i) => i.message);
  if (q.extraAckReasons.includes("total_above_2000")) warnings.push("Total is above Rs 2,000: placing this order needs an extra explicit confirmation.");
  if (q.extraAckReasons.includes("over_budget")) warnings.push(`Total Rs ${q.total} is above the user's budget of Rs ${q.budget}.`);
  return {
    restaurant: q.restaurant && { id: q.restaurant.id, name: q.restaurant.name, is_open: q.restaurant.isOpen },
    items: quoteItemsView(q),
    item_count: q.items.reduce((n, i) => n + i.quantity, 0),
    subtotal: q.subtotal,
    total: q.total,
    eta_minutes: q.items.length ? q.etaMinutes : null,
    delivery_address: q.address,
    budget: q.budget,
    requires_extra_acknowledgement: q.extraAckReasons.length > 0,
    can_checkout: q.items.length > 0 && q.issues.length === 0,
    warnings,
  };
}

/** Up to three dishes from the SAME restaurant that this user may eat, closest in price first. */
async function safeAlternatives(db: DbLike, ctx: UserCtx, blocked: typeof dishes.$inferSelect) {
  const rows = await db
    .select()
    .from(dishes)
    .where(and(eq(dishes.restaurantId, blocked.restaurantId), ne(dishes.baseName, blocked.baseName)))
    .orderBy(asc(dishes.id));
  return rows
    .filter((d) => judgeDish(ctx, d).ok)
    .sort((a, b) => Math.abs(a.price - blocked.price) - Math.abs(b.price - blocked.price))
    .slice(0, 3)
    .map((d) => ({ dish_id: d.id, name: d.name, price: d.price, veg_type: d.vegType }));
}

export async function clearCart(db: DbLike, userId: string) {
  const [cart] = await db.select().from(carts).where(eq(carts.userId, userId));
  if (cart) {
    await db.delete(cartItems).where(eq(cartItems.cartId, cart.id));
    await db.update(carts).set({ restaurantId: null, updatedAt: new Date() }).where(eq(carts.id, cart.id));
  }
}

/**
 * Adds, sets or removes a dish. Every rule that protects the user is enforced HERE, in code:
 *  - the dish must exist and its restaurant must be open and in the user's city
 *  - allergens and diet are checked (allergens first); a blocked dish never enters the cart
 *  - a cart holds one restaurant, unless the caller explicitly replaces it
 * Blocks are recorded in guardrail_events (outside the transaction, so the record survives the rollback).
 */
export async function addToCart(db: Db, actor: Actor, input: AddToCartInput) {
  const ctx = await loadUserCtx(db, actor.userId);

  const [found] = await db
    .select({ dish: dishes, restaurant: restaurants })
    .from(dishes)
    .innerJoin(restaurants, eq(restaurants.id, dishes.restaurantId))
    .where(eq(dishes.id, input.dish_id));
  if (!found) {
    throw new AppError("NOT_FOUND", `No dish with id ${input.dish_id}.`, {
      hint: "Use a dish id (like D0042) from get_menu or search_restaurants. Dish names are not accepted.",
    });
  }
  const { dish, restaurant } = found;
  const removing = input.mode === "set" && input.quantity === 0;

  if (!removing) {
    if (input.mode === "add" && input.quantity < 1) {
      throw new AppError("VALIDATION", "quantity must be at least 1 when adding.");
    }
    if (!restaurant.isOpen) {
      await recordGuardrail(db, actor, "add_to_cart", "CLOSED_RESTAURANT", { restaurant_id: restaurant.id, dish_id: dish.id });
      throw new AppError("RESTAURANT_CLOSED", `${restaurant.name} is closed and cannot take orders.`, {
        hint: "Search again; closed restaurants are hidden by default.",
        details: { restaurant_id: restaurant.id },
      });
    }
    if (restaurant.city !== ctx.city) {
      await recordGuardrail(db, actor, "add_to_cart", "OUT_OF_AREA", { restaurant_id: restaurant.id, restaurant_city: restaurant.city });
      throw new AppError("OUT_OF_AREA", `${restaurant.name} is in ${restaurant.city}, but your delivery address is in ${ctx.city}.`);
    }
    const verdict = judgeDish(ctx, dish);
    if (!verdict.ok) {
      await recordGuardrail(db, actor, "add_to_cart", verdict.kind, {
        dish_id: dish.id,
        dish_name: dish.name,
        conflicts: verdict.conflicts,
        diet: ctx.diet,
      });
      throw new AppError(verdict.kind, verdict.message, {
        hint: "Do NOT retry this dish. Tell the user why and offer one of the safe alternatives.",
        details: { dish_id: dish.id, conflicts: verdict.conflicts, alternatives: await safeAlternatives(db, ctx, dish) },
      });
    }
  }

  const outcome = await db.transaction(async (tx): Promise<{ blockedBy: string | null }> => {
    await tx.insert(carts).values({ userId: actor.userId }).onConflictDoNothing({ target: carts.userId });
    // lock the cart row so two concurrent calls cannot interleave
    const [cart] = await tx.select().from(carts).where(eq(carts.userId, actor.userId)).for("update");
    const existing = await tx.select().from(cartItems).where(eq(cartItems.cartId, cart!.id));

    if (!removing && cart!.restaurantId && cart!.restaurantId !== restaurant.id && existing.length > 0) {
      if (!input.replace_cart) return { blockedBy: cart!.restaurantId };
      await tx.delete(cartItems).where(eq(cartItems.cartId, cart!.id));
      existing.length = 0;
    }

    const current = existing.find((i) => i.dishId === dish.id);
    const next = input.mode === "set" ? input.quantity : (current?.quantity ?? 0) + input.quantity;
    if (next > MAX_QUANTITY_PER_ITEM) {
      throw new AppError("VALIDATION", `At most ${MAX_QUANTITY_PER_ITEM} of one dish per order.`);
    }

    if (next === 0) {
      if (current) await tx.delete(cartItems).where(eq(cartItems.id, current.id));
    } else if (current) {
      await tx.update(cartItems).set({ quantity: next }).where(eq(cartItems.id, current.id));
    } else {
      await tx.insert(cartItems).values({ cartId: cart!.id, dishId: dish.id, quantity: next });
    }

    const remaining = await tx.select({ id: cartItems.id }).from(cartItems).where(eq(cartItems.cartId, cart!.id));
    await tx
      .update(carts)
      .set({ restaurantId: remaining.length > 0 ? restaurant.id : null, updatedAt: new Date() })
      .where(eq(carts.id, cart!.id));
    return { blockedBy: null };
  });

  if (outcome.blockedBy) {
    const current = outcome.blockedBy;
    await recordGuardrail(db, actor, "add_to_cart", "CROSS_RESTAURANT_CART", { cart_restaurant: current, requested_restaurant: restaurant.id });
    throw new AppError("CROSS_RESTAURANT_CART", `Your cart already has items from another restaurant.`, {
      hint: "A cart holds one restaurant. Ask the user whether to start a new cart; if they agree, call again with replace_cart=true.",
      details: { cart_restaurant_id: current, requested_restaurant_id: restaurant.id },
    });
  }

  return cartView(db, ctx);
}
