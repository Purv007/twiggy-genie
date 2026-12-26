import { desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { orderItems, orders, restaurants } from "../db/schema.js";

export interface OrderHistory {
  recent: { order_id: string; restaurant: { id: string; name: string }; total: number; placed_at: string; status: string; items: { dish_id: string; name: string; quantity: number }[] }[];
  /** the restaurant the user has ordered from most often (at least twice), with what they got last time */
  usual: { restaurant: { id: string; name: string }; times: number; last_items: { dish_id: string; name: string; quantity: number }[] } | null;
}

/** The user's last orders and their "usual". Powers "your usual from <restaurant>?" (README G2). */
export async function getOrderHistory(db: Db, userId: string, limit = 8): Promise<OrderHistory> {
  const rows = await db
    .select({ o: orders, restaurantName: restaurants.name })
    .from(orders)
    .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
    .where(eq(orders.userId, userId))
    .orderBy(desc(orders.placedAt))
    .limit(limit);

  const recent: OrderHistory["recent"] = [];
  for (const { o, restaurantName } of rows) {
    if (o.status === "CANCELLED") continue;
    const items = await db.select().from(orderItems).where(eq(orderItems.orderId, o.id));
    recent.push({
      order_id: o.code,
      restaurant: { id: o.restaurantId, name: restaurantName },
      total: o.total,
      placed_at: o.placedAt.toISOString(),
      status: o.status,
      items: items.map((i) => ({ dish_id: i.dishId, name: i.name, quantity: i.quantity })),
    });
  }

  const counts = new Map<string, number>();
  for (const r of recent) counts.set(r.restaurant.id, (counts.get(r.restaurant.id) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const usualOrder = top && top[1] >= 2 ? recent.find((r) => r.restaurant.id === top[0]) : undefined;

  return {
    recent: recent.slice(0, 5),
    usual: usualOrder && top ? { restaurant: usualOrder.restaurant, times: top[1], last_items: usualOrder.items } : null,
  };
}
