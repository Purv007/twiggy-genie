import { and, desc, eq } from "drizzle-orm";
import { CANCELLABLE_STATUSES, CONFIRMATION_TTL_SECONDS, HIGH_VALUE_THRESHOLD_INR, type OrderStatus } from "@twiggy/shared";
import type { Db } from "../db/client.js";
import { cartItems, carts, orderConfirmations, orderItems, orders, restaurants } from "../db/schema.js";
import { AppError, isUniqueViolation, type ErrorCode } from "../errors.js";
import { newConfirmationId, newOrderCode } from "../lib/ids.js";
import type { CancelOrderInput, PlaceOrderInput, TrackOrderInput } from "../schemas.js";
import { loadUserCtx, type Actor, type DbLike } from "./context.js";
import { recordGuardrail } from "./guardrails.js";
import { buildQuote, quoteItemsView, type Quote } from "./quote.js";
import { buildSchedule, buildTimeline, deriveStatus, remainingSimMinutes, type SimConfig } from "./simulator.js";

type OrderRow = typeof orders.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ------------------------------------------------------------------ preview
/**
 * Step 1 of ordering. Re-validates the whole cart and, only if it is clean, issues a single-use
 * confirmation id bound to this user, this exact cart, this total and this delivery point, valid for 5 minutes.
 */
export async function previewOrder(db: Db, actor: Actor) {
  const ctx = await loadUserCtx(db, actor.userId);
  const quote = await buildQuote(db, ctx);

  if (quote.items.length === 0) {
    throw new AppError("CART_EMPTY", "The cart is empty.", { hint: "Add dishes with add_to_cart first." });
  }
  await refuseOnIssues(db, actor, "preview_order", quote);

  const now = new Date();
  const confirmationId = newConfirmationId();
  const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_SECONDS * 1000);
  const needsExtra = quote.extraAckReasons.length > 0;

  const summary = {
    restaurant: { id: quote.restaurant!.id, name: quote.restaurant!.name, city: quote.restaurant!.city, is_open: quote.restaurant!.isOpen },
    items: quoteItemsView(quote),
    subtotal: quote.subtotal,
    total: quote.total,
    eta_minutes: quote.etaMinutes,
    delivery_address: quote.address,
  };

  await db.insert(orderConfirmations).values({
    id: confirmationId,
    userId: actor.userId,
    restaurantId: quote.restaurant!.id,
    cartHash: quote.cartHash,
    total: quote.total,
    needsExtraAck: needsExtra,
    snapshot: summary,
    createdAt: now,
    expiresAt,
  });

  return {
    confirmation_id: confirmationId,
    expires_at: expiresAt.toISOString(),
    expires_in_seconds: CONFIRMATION_TTL_SECONDS,
    ...summary,
    requires_extra_acknowledgement: needsExtra,
    extra_acknowledgement_reasons: quote.extraAckReasons,
    next_step: needsExtra
      ? `Show this preview to the user. The total is Rs ${quote.total}, which is ${describeReasons(quote)}. Ask a SEPARATE explicit question about the higher amount; only after they say yes, call place_order with acknowledge_extra=true.`
      : "Show this preview to the user and wait for an explicit yes. Only then call place_order with this confirmation_id.",
  };
}

function describeReasons(q: Quote): string {
  const parts: string[] = [];
  if (q.extraAckReasons.includes("total_above_2000")) parts.push(`above Rs ${HIGH_VALUE_THRESHOLD_INR}`);
  if (q.extraAckReasons.includes("over_budget")) parts.push(`above their budget of Rs ${q.budget}`);
  return parts.join(" and ");
}

const ISSUE_TO_ERROR: Record<Quote["issues"][number]["kind"], ErrorCode> = {
  ALLERGEN_BLOCK: "ALLERGEN_BLOCK",
  DIET_BLOCK: "DIET_BLOCK",
  CLOSED_RESTAURANT: "RESTAURANT_CLOSED",
  OUT_OF_AREA: "OUT_OF_AREA",
};

/** Turns the first blocking issue of a quote into the matching error, after auditing every one of them. */
async function refuseOnIssues(db: Db, actor: Actor, tool: string, quote: Quote): Promise<void> {
  if (quote.issues.length === 0) return;
  for (const issue of quote.issues) {
    await recordGuardrail(db, actor, tool, issue.kind, { dish_id: issue.dishId, message: issue.message });
  }
  const first = quote.issues[0]!;
  throw new AppError(ISSUE_TO_ERROR[first.kind], first.message, {
    hint: "Remove the offending item from the cart (add_to_cart with mode 'set' and quantity 0), tell the user, then preview again.",
    details: { issues: quote.issues },
  });
}

// ------------------------------------------------------------------ place
/**
 * Step 2 of ordering. Succeeds only with a confirmation that is owned by the caller, unexpired, unused,
 * and whose cart hash still matches the live cart. All of it runs in ONE transaction that locks the
 * confirmation row, so two simultaneous calls with the same id produce exactly one order.
 */
export async function placeOrder(db: Db, actor: Actor, input: PlaceOrderInput, sim: SimConfig) {
  const ctx = await loadUserCtx(db, actor.userId);

  const reject = async (reason: string, message: string, hint: string, extra: Record<string, unknown> = {}): Promise<never> => {
    await recordGuardrail(db, actor, "place_order", "CONFIRMATION_INVALID", { reason, ...extra });
    throw new AppError("CONFIRMATION_INVALID", message, { hint, details: { reason, ...extra } });
  };

  return db.transaction(async (tx) => {
    // another user's confirmation id is reported as "not found": never reveal that it exists
    const [conf] = await tx
      .select()
      .from(orderConfirmations)
      .where(and(eq(orderConfirmations.id, input.confirmation_id), eq(orderConfirmations.userId, actor.userId)))
      .for("update");

    if (!conf) {
      return reject("not_found", "Unknown confirmation id.", "Call preview_order, show the user the preview, then use the confirmation_id it returns.");
    }
    if (conf.usedAt) {
      const [prev] = await tx.select({ code: orders.code }).from(orders).where(eq(orders.confirmationId, conf.id));
      return reject("already_used", "This confirmation id was already used.", "Each preview can be placed only once. Use track_order to follow the existing order.", {
        order_id: prev?.code,
      });
    }
    if (conf.expiresAt.getTime() <= Date.now()) {
      return reject("expired", "This confirmation id has expired.", "Call preview_order again and show the user the new preview.");
    }

    const quote = await buildQuote(tx, ctx);
    if (quote.items.length === 0) {
      return reject("cart_changed", "The cart is now empty.", "Rebuild the cart and call preview_order again.");
    }
    await refuseOnIssues(db, actor, "place_order", quote);
    if (quote.cartHash !== conf.cartHash) {
      return reject("cart_changed", "The cart (or delivery address) changed after the preview.", "Call preview_order again and show the user the updated preview.");
    }

    if (conf.needsExtraAck && !input.acknowledge_extra) {
      const kind = quote.extraAckReasons.includes("total_above_2000") ? "HIGH_VALUE_GATE" : "OVER_BUDGET_GATE";
      await recordGuardrail(db, actor, "place_order", kind, { total: quote.total, budget: quote.budget, reasons: quote.extraAckReasons });
      throw new AppError(
        "EXTRA_ACK_REQUIRED",
        `The total of Rs ${quote.total} is ${describeReasons(quote)}, so it needs one more explicit confirmation from the user.`,
        {
          hint: "Ask the user a separate question about the higher amount. Only if they agree, call place_order again with acknowledge_extra=true. The confirmation_id is still valid.",
          details: { total: quote.total, budget: quote.budget, reasons: quote.extraAckReasons },
        },
      );
    }

    const placedAt = new Date();
    const schedule = buildSchedule(placedAt, quote.prepMinutes, quote.etaMinutes, sim);

    let order: OrderRow | undefined;
    for (let attempt = 0; attempt < 5 && !order; attempt++) {
      try {
        // a savepoint, so a rare order-code collision does not abort the whole transaction
        order = await tx.transaction(async (sp) => {
          const [row] = await sp
            .insert(orders)
            .values({
              code: newOrderCode(),
              userId: actor.userId,
              restaurantId: quote.restaurant!.id,
              confirmationId: conf.id,
              status: "PLACED",
              subtotal: quote.subtotal,
              total: quote.total,
              etaMinutes: quote.etaMinutes,
              distanceKm: quote.distanceKm,
              deliveryAddress: quote.address,
              placedAt,
              ...schedule,
            })
            .returning();
          return row!;
        });
      } catch (err) {
        if (!isUniqueViolation(err) || attempt === 4) throw err;
      }
    }

    await tx.insert(orderItems).values(
      quote.items.map((i) => ({
        orderId: order!.id,
        dishId: i.dishId,
        name: i.name,
        unitPrice: i.unitPrice,
        quantity: i.quantity,
        vegType: i.vegType,
        allergens: i.allergens,
      })),
    );
    await tx.update(orderConfirmations).set({ usedAt: placedAt }).where(eq(orderConfirmations.id, conf.id));

    const [cart] = await tx.select().from(carts).where(eq(carts.userId, actor.userId));
    if (cart) {
      await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));
      await tx.update(carts).set({ restaurantId: null, updatedAt: placedAt }).where(eq(carts.id, cart.id));
    }

    return orderView(tx, order!, sim, placedAt);
  });
}

// ------------------------------------------------------------------ read / track / cancel
async function orderView(db: DbLike, o: OrderRow, sim: SimConfig, now = new Date()) {
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, o.id));
  const [rest] = await db.select({ id: restaurants.id, name: restaurants.name }).from(restaurants).where(eq(restaurants.id, o.restaurantId));
  const status = deriveStatus(o, now);
  const cancellable = (CANCELLABLE_STATUSES as readonly OrderStatus[]).includes(status);
  return {
    order_id: o.code,
    order_uuid: o.id,
    status,
    restaurant: rest ?? { id: o.restaurantId, name: "" },
    items: items.map((i) => ({ name: i.name, unit_price: i.unitPrice, quantity: i.quantity, line_total: i.unitPrice * i.quantity })),
    subtotal: o.subtotal,
    total: o.total,
    eta_minutes: o.etaMinutes,
    eta_minutes_remaining: remainingSimMinutes(o, now, sim),
    placed_at: o.placedAt.toISOString(),
    delivery_address: o.deliveryAddress,
    cancellable,
    ...(o.cancelledAt ? { cancelled_at: o.cancelledAt.toISOString(), cancel_reason: o.cancelReason } : {}),
    timeline: buildTimeline(o, now),
  };
}

async function findOrder(db: DbLike, userId: string, idOrCode: string | undefined, lock = false): Promise<OrderRow> {
  const owned = eq(orders.userId, userId);
  let where;
  if (!idOrCode) where = owned;
  else if (UUID_RE.test(idOrCode)) where = and(owned, eq(orders.id, idOrCode.toLowerCase()));
  else where = and(owned, eq(orders.code, idOrCode.trim().toUpperCase()));

  const q = db.select().from(orders).where(where).orderBy(desc(orders.placedAt)).limit(1);
  const [row] = lock ? await q.for("update") : await q;
  if (!row) {
    throw new AppError("NOT_FOUND", idOrCode ? `No order ${idOrCode} on this account.` : "You have no orders yet.", {
      hint: idOrCode ? "Check the order code (like TWG-7K2M9Q) from place_order." : undefined,
    });
  }
  return row;
}

/** Persists the derived status so list queries and dashboards see it; the timestamps stay the truth. */
async function syncStatus(db: DbLike, o: OrderRow, now: Date): Promise<OrderRow> {
  const status = deriveStatus(o, now);
  if (status === o.status) return o;
  await db.update(orders).set({ status }).where(eq(orders.id, o.id));
  return { ...o, status };
}

export async function trackOrder(db: Db, userId: string, input: TrackOrderInput, sim: SimConfig) {
  const now = new Date();
  const order = await syncStatus(db, await findOrder(db, userId, input.order_id), now);
  return orderView(db, order, sim, now);
}

export async function listOrders(db: Db, userId: string, sim: SimConfig, limit = 20) {
  const now = new Date();
  const rows = await db.select().from(orders).where(eq(orders.userId, userId)).orderBy(desc(orders.placedAt)).limit(limit);
  const out = [];
  for (const row of rows) out.push(await orderView(db, await syncStatus(db, row, now), sim, now));
  return out;
}

export async function cancelOrder(db: Db, actor: Actor, input: CancelOrderInput, sim: SimConfig) {
  return db.transaction(async (tx) => {
    const now = new Date();
    const order = await findOrder(tx, actor.userId, input.order_id, true);
    const status = deriveStatus(order, now);
    if (!(CANCELLABLE_STATUSES as readonly OrderStatus[]).includes(status)) {
      throw new AppError(
        "ORDER_NOT_CANCELLABLE",
        status === "CANCELLED" ? "This order is already cancelled." : `This order is already ${status.replaceAll("_", " ").toLowerCase()} and can no longer be cancelled.`,
        { hint: "Orders can only be cancelled before the restaurant starts preparing them.", details: { status } },
      );
    }
    const [updated] = await tx
      .update(orders)
      .set({ status: "CANCELLED", cancelledAt: now, cancelReason: input.reason ?? null })
      .where(eq(orders.id, order.id))
      .returning();
    return orderView(tx, updated!, sim, now);
  });
}


const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });

/**
 * Follows one order until it is delivered or cancelled. Yields on every status change and then about every
 * 15 seconds with the updated minutes remaining. Sleeps until the next stage is due instead of polling hard,
 * so a watched order costs almost nothing.
 */
export async function* watchOrder(db: Db, userId: string, idOrCode: string | undefined, sim: SimConfig, signal?: AbortSignal) {
  let lastStatus: string | null = null;
  while (!signal?.aborted) {
    const now = new Date();
    const order = await syncStatus(db, await findOrder(db, userId, idOrCode), now);
    const view = await orderView(db, order, sim, now);
    yield { view, changed: view.status !== lastStatus };
    lastStatus = view.status;
    if (view.status === "DELIVERED" || view.status === "CANCELLED") return;
    const upcoming = [order.acceptDueAt, order.prepareDueAt, order.dispatchDueAt, order.deliverDueAt].map((d) => d.getTime()).filter((t) => t > now.getTime());
    const untilNext = upcoming.length ? Math.min(...upcoming) - now.getTime() + 50 : 1000;
    await sleep(Math.min(Math.max(untilNext, 250), 15_000), signal);
  }
}
