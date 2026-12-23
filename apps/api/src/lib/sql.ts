import { sql, type SQL } from "drizzle-orm";
import { ALLERGENS, type Diet } from "@twiggy/shared";
import { dishes } from "../db/schema.js";

/**
 * Builds ARRAY['peanut','soy']::text[] from values that are checked against the closed allergen
 * vocabulary, so nothing user-controlled is ever spliced into SQL.
 */
export function allergenArray(values: readonly string[]): SQL {
  for (const v of values) {
    if (!(ALLERGENS as readonly string[]).includes(v)) throw new Error(`refusing unknown allergen "${v}"`);
  }
  return sql.raw(`ARRAY[${values.map((v) => `'${v}'`).join(",")}]::text[]`);
}

/** SQL predicate for "this diet may eat this dish" (mirrors dietAllowsDish in @twiggy/shared). */
export function dietPredicate(diet: Diet): SQL | undefined {
  switch (diet) {
    case "veg":
      return sql`${dishes.vegType} = 'veg'`;
    case "eggetarian":
      return sql`${dishes.vegType} in ('veg','egg')`;
    case "jain":
      return sql`(${dishes.vegType} = 'veg' and ${dishes.jainFriendly})`;
    case "nonveg":
      return undefined;
  }
}

/** Escapes % and _ so user text matches literally inside ILIKE. */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}
