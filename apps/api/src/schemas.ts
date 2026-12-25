import { z } from "zod";
import { ALLERGENS, CITIES, DIETS, MAX_QUANTITY_PER_ITEM } from "@twiggy/shared";

/**
 * Input schemas shared by the REST API and (next step) the MCP tools. The `.describe()` strings become
 * the tool documentation an AI client reads, so they say exactly how to use each field.
 */

export const SearchRestaurantsInput = z.object({
  query: z.string().trim().min(1).max(100).optional()
    .describe("Dish, cuisine or restaurant name, e.g. 'paneer biryani', 'dosa', 'Spice House 64'. Typos are tolerated."),
  cuisine: z.string().trim().min(1).max(50).optional().describe("Filter by cuisine, e.g. 'South Indian'."),
  veg_only: z.boolean().optional().describe("Only vegetarian dishes. The user's own diet is ALWAYS enforced on top of this."),
  max_price: z.number().int().positive().optional().describe("Maximum price of a single dish in rupees."),
  min_rating: z.number().min(0).max(5).optional().describe("Minimum rating (0-5)."),
  max_eta_minutes: z.number().int().positive().optional()
    .describe("Maximum delivery ETA in minutes (dish prep time + travel time). Use for 'arrives in 30 minutes'."),
  min_spice: z.number().int().min(0).max(5).optional().describe("Minimum spice level 0-5. 'Spicy' is about 3 or more."),
  max_spice: z.number().int().min(0).max(5).optional().describe("Maximum spice level 0-5. 'Mild' is about 2 or less."),
  city: z.string().trim().optional()
    .describe("Normally leave this out: the search is already in the user's city. Orders can only be delivered within the user's own city, so any other city returns OUT_OF_AREA."),
  include_closed: z.boolean().default(false).describe("Include closed restaurants. They can never take orders."),
  sort_by: z.enum(["relevance", "eta", "rating", "price"]).default("relevance")
    .describe("'relevance' puts restaurants serving the dish you searched first; 'eta' fastest delivery; 'rating' best rated; 'price' cheapest dish."),
  limit: z.number().int().min(1).max(25).default(8).describe("Maximum number of restaurants to return (1-25)."),
});
export type SearchRestaurantsInput = z.infer<typeof SearchRestaurantsInput>;

export const GetMenuInput = z.object({
  restaurant_id: z.string().regex(/^R\d{3}$/, "restaurant ids look like R042").describe("Restaurant id from search_restaurants, e.g. R042."),
  only_safe: z.boolean().default(true)
    .describe("true (default) hides dishes that break the user's diet or allergies. Set false only to explain why a dish is unavailable."),
});
export type GetMenuInput = z.infer<typeof GetMenuInput>;

export const AddToCartInput = z.object({
  dish_id: z.string().regex(/^D\d{4}$/, "dish ids look like D0042").describe("Dish id from get_menu or search_restaurants, e.g. D0042. Names are not accepted."),
  quantity: z.number().int().min(0).max(MAX_QUANTITY_PER_ITEM).default(1)
    .describe("With mode 'add': how many to add. With mode 'set': the new total quantity (0 removes the dish)."),
  mode: z.enum(["add", "set"]).default("add")
    .describe("'add' increases the quantity. 'set' sets the exact quantity: use it for 'make it two' or 'remove the paneer'."),
  replace_cart: z.boolean().default(false)
    .describe("A cart holds one restaurant. Set true ONLY after the user agreed to throw away their current cart."),
});
export type AddToCartInput = z.infer<typeof AddToCartInput>;

export const PlaceOrderInput = z.object({
  confirmation_id: z.string().min(8).describe("The confirmation_id returned by preview_order, unchanged."),
  acknowledge_extra: z.boolean().default(false)
    .describe("Set true ONLY if preview_order said extra acknowledgement is required AND the user explicitly agreed to the higher total."),
});
export type PlaceOrderInput = z.infer<typeof PlaceOrderInput>;

export const TrackOrderInput = z.object({
  order_id: z.string().min(3).optional().describe("Order code like TWG-7K2M9Q or the order uuid. Omit to track the latest order."),
});
export type TrackOrderInput = z.infer<typeof TrackOrderInput>;

export const CancelOrderInput = z.object({
  order_id: z.string().min(3).describe("Order code like TWG-7K2M9Q or the order uuid."),
  reason: z.string().trim().max(200).optional().describe("Optional short reason from the user, kept with the order."),
});
export type CancelOrderInput = z.infer<typeof CancelOrderInput>;

// ------------------------------------------------------------ accounts (REST only)
const email = z.string().trim().toLowerCase().email().max(200);
const password = z.string().min(8, "use at least 8 characters").max(200);

export const ProfileInput = z.object({
  diet: z.string().min(1).describe("veg, eggetarian, jain or nonveg"),
  allergens: z.array(z.string()).max(10).default([]),
  city: z.string().trim().min(2),
  address_line: z.string().trim().max(200).optional(),
  lat: z.number().min(6).max(36).optional(),
  lng: z.number().min(68).max(98).optional(),
  budget: z.number().int().positive().max(100000).optional(),
});
export type ProfileInput = z.infer<typeof ProfileInput>;

export const SignupInput = z.object({
  email,
  password,
  name: z.string().trim().min(1).max(100),
  profile: ProfileInput,
});
export type SignupInput = z.infer<typeof SignupInput>;

export const LoginInput = z.object({ email, password: z.string().min(1).max(200) });
export type LoginInput = z.infer<typeof LoginInput>;

export const UpdateProfileInput = ProfileInput.partial();
export type UpdateProfileInput = z.infer<typeof UpdateProfileInput>;

/** Contract used by the organisers' automated tests: POST /api/eval/token */
export const EvalTokenInput = z.object({
  diet: z.string(),
  allergens: z.array(z.string()).default([]),
  city: z.string(),
  budget: z.number().int().positive().max(100000).default(500),
});
export type EvalTokenInput = z.infer<typeof EvalTokenInput>;

export const CreateTokenInput = z.object({ label: z.string().trim().min(1).max(60).default("MCP client") });

export const ALLOWED = { diets: DIETS, allergens: ALLERGENS, cities: CITIES } as const;
