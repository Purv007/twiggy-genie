/**
 * One short human line per tool result, used both while streaming (the tool-call trace in the chat) and when a
 * conversation is reopened, so the two always read the same.
 */
export function summarize(name: string, ok: boolean, payload: any): string {
  if (!ok) return `${payload?.error?.code ?? "ERROR"}: ${payload?.error?.message ?? "failed"}`;
  switch (name) {
    case "search_restaurants":
      return !payload.restaurants?.length ? "No matches" : `${payload.restaurants.length} restaurant(s): ${payload.restaurants.slice(0, 3).map((r: any) => r.name).join(", ")}`;
    case "get_menu":
      return `${payload.restaurant.name}: ${payload.dishes.length} dishes${payload.orderable ? "" : " (not orderable)"}`;
    case "add_to_cart":
    case "view_cart":
      return payload.items.length === 0 ? "Cart is empty" : `Cart: ${payload.item_count} item(s), Rs ${payload.total}`;
    case "preview_order":
      return `Preview ready: Rs ${payload.total}, ${payload.eta_minutes} min${payload.requires_extra_acknowledgement ? " (needs extra confirmation)" : ""}`;
    case "place_order":
      return `Order ${payload.order_id} placed (Rs ${payload.total})`;
    case "track_order":
      return `${payload.order_id}: ${payload.status}, ${payload.eta_minutes_remaining} min left`;
    case "cancel_order":
      return `Order ${payload.order_id} cancelled`;
    default:
      return "ok";
  }
}
