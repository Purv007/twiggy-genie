/**
 * What the MODEL is shown of each tool result. The full result still goes to the browser (the tool-call trace, the
 * cart panel), but the model only needs the fields it reasons with. Leaving out descriptions, opening hours, counters
 * and timelines cuts the prompt by roughly half on search and menu results, which makes every turn faster and
 * stretches the free-tier token quota.
 */

const dish = (d: any) => ({ id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, spice_level: d.spice_level, eta_minutes: d.eta_minutes, rating: d.rating });

const cart = (p: any) => ({
  restaurant: p.restaurant ? { id: p.restaurant.id, name: p.restaurant.name } : null,
  items: p.items,
  item_count: p.item_count,
  total: p.total,
  eta_minutes: p.eta_minutes,
  delivery_address: p.delivery_address ? { line: p.delivery_address.line, city: p.delivery_address.city } : null,
  budget: p.budget,
  requires_extra_acknowledgement: p.requires_extra_acknowledgement,
  can_checkout: p.can_checkout,
  warnings: p.warnings,
});

const order = (p: any) => ({
  order_id: p.order_id,
  status: p.status,
  restaurant: { name: p.restaurant?.name },
  items: (p.items ?? []).map((i: any) => ({ name: i.name, quantity: i.quantity, line_total: i.line_total })),
  total: p.total,
  eta_minutes: p.eta_minutes,
  eta_minutes_remaining: p.eta_minutes_remaining,
  cancellable: p.cancellable,
  ...(p.cancel_reason ? { cancel_reason: p.cancel_reason } : {}),
});

export function compactForModel(tool: string, p: any): unknown {
  switch (tool) {
    case "search_restaurants":
      return {
        city: p.city,
        total_matching_restaurants: p.total_matching_restaurants,
        restaurants: p.restaurants.map((r: any) => ({
          id: r.id,
          name: r.name,
          cuisine: r.cuisine,
          rating: r.rating,
          distance_km: r.distance_km,
          ...(r.is_open ? {} : { is_open: false }),
          dishes: r.matching_dishes.map(dish),
        })),
        ...(p.blocked_by_profile ? { blocked_by_profile: p.blocked_by_profile } : {}),
        ...(p.notes?.length ? { notes: p.notes } : {}),
      };
    case "get_menu":
      return {
        restaurant: { id: p.restaurant.id, name: p.restaurant.name, cuisine: p.restaurant.cuisine, rating: p.restaurant.rating, is_open: p.restaurant.is_open },
        orderable: p.orderable,
        ...(p.note ? { note: p.note } : {}),
        hidden_by_profile: p.hidden_by_profile,
        dishes: p.dishes.map((d: any) => ({
          ...dish(d),
          ...(d.allergens?.length ? { allergens: d.allergens } : {}),
          ...(d.jain_friendly ? { jain_friendly: true } : {}),
          ...(d.safe_for_you === false ? { blocked_reason: d.blocked_reason } : {}),
        })),
      };
    case "add_to_cart":
    case "view_cart":
      return cart(p);
    case "preview_order":
      return {
        restaurant: { name: p.restaurant.name },
        items: p.items,
        total: p.total,
        eta_minutes: p.eta_minutes,
        delivery_address: { line: p.delivery_address?.line ?? null, city: p.delivery_address?.city },
        requires_extra_acknowledgement: p.requires_extra_acknowledgement,
        extra_acknowledgement_reasons: p.extra_acknowledgement_reasons,
        // Genie's own instruction. The server's text refers to a confirmation id that the agent loop handles for you.
        next_step: p.requires_extra_acknowledgement
          ? `Show this preview and ask: place this order? Do not call place_order yet. After they say yes, ask ONE separate question that states the total (Rs ${p.total}) and why it needs extra confirmation, and wait for a second yes.`
          : "Show this preview and ask the user whether to place the order. Do not call place_order until they reply with a clear yes.",
      };
    case "place_order":
    case "track_order":
    case "cancel_order":
      return order(p);
    default:
      return p;
  }
}
