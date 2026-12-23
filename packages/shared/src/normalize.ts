import { ALLERGENS, CITIES, DIETS, type Allergen, type City, type Diet } from "./constants.js";

/**
 * AI clients and humans type free text ("Bangalore", "peanuts", "non-veg"). These helpers map it onto the
 * fixed vocabulary. Anything not recognised is reported, never guessed, because a wrong guess about an
 * allergen is a safety bug.
 */

const key = (s: string) => s.trim().toLowerCase().replace(/[\s\-]+/g, "_");

const CITY_ALIASES: Record<string, City> = {
  bengaluru: "Bengaluru",
  bangalore: "Bengaluru",
  blr: "Bengaluru",
  mumbai: "Mumbai",
  bombay: "Mumbai",
  delhi: "Delhi",
  new_delhi: "Delhi",
  hyderabad: "Hyderabad",
  chennai: "Chennai",
  madras: "Chennai",
  pune: "Pune",
  poona: "Pune",
};

export function normalizeCity(input: string): City | null {
  const k = key(input);
  return CITY_ALIASES[k] ?? CITIES.find((c) => c.toLowerCase() === k) ?? null;
}

const DIET_ALIASES: Record<string, Diet> = {
  veg: "veg",
  vegetarian: "veg",
  pure_veg: "veg",
  eggetarian: "eggetarian",
  ovo_vegetarian: "eggetarian",
  jain: "jain",
  nonveg: "nonveg",
  non_veg: "nonveg",
  non_vegetarian: "nonveg",
  nonvegetarian: "nonveg",
  meat: "nonveg",
};

export function normalizeDiet(input: string): Diet | null {
  const k = key(input);
  return DIET_ALIASES[k] ?? DIETS.find((d) => d === k) ?? null;
}

/** One free-text allergy can expand to several allergens ("nuts" means both peanut and tree nuts). */
const ALLERGEN_ALIASES: Record<string, Allergen[]> = {
  dairy: ["dairy"],
  milk: ["dairy"],
  lactose: ["dairy"],
  gluten: ["gluten"],
  wheat: ["gluten"],
  soy: ["soy"],
  soya: ["soy"],
  peanut: ["peanut"],
  peanuts: ["peanut"],
  groundnut: ["peanut"],
  groundnuts: ["peanut"],
  tree_nut: ["tree_nut"],
  tree_nuts: ["tree_nut"],
  treenut: ["tree_nut"],
  treenuts: ["tree_nut"],
  nut: ["peanut", "tree_nut"],
  nuts: ["peanut", "tree_nut"],
  egg: ["egg"],
  eggs: ["egg"],
  shellfish: ["shellfish"],
  seafood: ["shellfish"],
  prawn: ["shellfish"],
  prawns: ["shellfish"],
  shrimp: ["shellfish"],
};

export function normalizeAllergens(list: readonly string[]): { allergens: Allergen[]; unknown: string[] } {
  const out = new Set<Allergen>();
  const unknown: string[] = [];
  for (const raw of list) {
    const k = key(raw);
    const hit = ALLERGEN_ALIASES[k] ?? (ALLERGENS.includes(k as Allergen) ? [k as Allergen] : undefined);
    if (hit) hit.forEach((a) => out.add(a));
    else unknown.push(raw);
  }
  return { allergens: ALLERGENS.filter((a) => out.has(a)), unknown };
}
