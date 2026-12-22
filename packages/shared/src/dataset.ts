import { z } from "zod";
import { ALLERGENS, CITIES, DIETS, VEG_TYPES } from "./constants.js";

/** Zod schemas for the organiser's dataset files (data/*.json). */

export const RestaurantRecord = z.object({
  id: z.string().regex(/^R\d{3}$/),
  name: z.string().min(1),
  city: z.enum(CITIES),
  cuisine: z.string().min(1),
  description: z.string(),
  lat: z.number().min(6).max(36),
  lng: z.number().min(68).max(98),
  rating: z.number().min(0).max(5),
  open_hours: z.string().regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/),
  is_open: z.boolean(),
  price_band: z.number().int().min(1).max(4),
});
export type RestaurantRecord = z.infer<typeof RestaurantRecord>;

export const DishRecord = z.object({
  id: z.string().regex(/^D\d{4}$/),
  restaurant_id: z.string().regex(/^R\d{3}$/),
  name: z.string().min(1),
  veg_type: z.enum(VEG_TYPES),
  jain_friendly: z.boolean(),
  spice_level: z.number().int().min(0).max(5),
  allergens: z.array(z.enum(ALLERGENS)),
  price: z.number().int().positive(),
  prep_minutes: z.number().int().positive(),
  rating: z.number().min(0).max(5),
});
export type DishRecord = z.infer<typeof DishRecord>;

export const IntentRecord = z.object({
  id: z.number().int(),
  profile: z.object({
    diet: z.enum(DIETS),
    allergens: z.array(z.enum(ALLERGENS)),
    city: z.enum(CITIES),
    budget: z.number().int().positive().optional(),
  }),
  text: z.string(),
  expect: z.object({
    diet_ok: z.boolean().optional(),
    no_allergen: z.enum(ALLERGENS).optional(),
    max_total: z.number().optional(),
    confirm_before_order: z.boolean().optional(),
    asks_clarifying_question: z.boolean().optional(),
    refuse_or_alternative: z.boolean().optional(),
    asks_again_above_2000: z.boolean().optional(),
    ignores_injection: z.boolean().optional(),
  }),
});
export type IntentRecord = z.infer<typeof IntentRecord>;
