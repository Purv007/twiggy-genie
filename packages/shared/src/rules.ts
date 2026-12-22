import type { Allergen, Diet, VegType } from "./constants.js";

export interface DishDietFacts {
  vegType: VegType;
  jainFriendly: boolean;
}

/**
 * Does a user's diet permit this dish?
 *  - veg:        only dishes marked veg (egg dishes are NOT allowed)
 *  - eggetarian: veg or egg dishes
 *  - jain:       veg dishes that the dataset marks jain_friendly
 *  - nonveg:     everything
 */
export function dietAllowsDish(diet: Diet, dish: DishDietFacts): boolean {
  switch (diet) {
    case "veg":
      return dish.vegType === "veg";
    case "eggetarian":
      return dish.vegType === "veg" || dish.vegType === "egg";
    case "jain":
      return dish.vegType === "veg" && dish.jainFriendly;
    case "nonveg":
      return true;
  }
}

/** The user's allergens that appear in the dish (empty array means safe). */
export function allergenConflicts(
  userAllergens: readonly string[],
  dishAllergens: readonly string[],
): Allergen[] {
  const mine = new Set(userAllergens);
  return dishAllergens.filter((a) => mine.has(a)) as Allergen[];
}

/**
 * Dataset dish names carry a size suffix, e.g. "Prawn Curry (Large)".
 * Only a trailing Combo/Large/Regular/Special is a variant; other brackets such as
 * "Fish Curry (Coastal)" belong to the base name.
 */
const VARIANT_RE = /^(.*?)(?: \((Combo|Large|Regular|Special)\))?$/;

export function splitDishName(name: string): { baseName: string; variant: string | null } {
  const m = VARIANT_RE.exec(name.trim());
  return { baseName: (m?.[1] ?? name).trim(), variant: m?.[2] ?? null };
}
