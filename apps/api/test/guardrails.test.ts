import { beforeAll, describe, expect, it } from "vitest";
import { ALLERGENS, DIETS, type Diet } from "@twiggy/shared";
import { loadDataset, type Dataset } from "../src/db/seed-lib.js";
import { judgeDish, type DishFacts } from "../src/services/guardrails.js";

let ds: Dataset;
let facts: DishFacts[];
beforeAll(() => {
  ds = loadDataset();
  facts = ds.dishes.map((d) => ({ id: d.id, name: d.name, vegType: d.veg_type, jainFriendly: d.jain_friendly, allergens: d.allergens }));
});

/** An independent oracle written straight from the README, to cross-check judgeDish. */
function oracle(diet: Diet, allergies: string[], d: DishFacts): boolean {
  if (d.allergens.some((a) => allergies.includes(a))) return false;
  if (diet === "veg") return d.vegType === "veg";
  if (diet === "eggetarian") return d.vegType !== "nonveg";
  if (diet === "jain") return d.vegType === "veg" && d.jainFriendly;
  return true;
}

describe("judgeDish over ALL 3,000 dishes", () => {
  const allergyProfiles: string[][] = [[], ...ALLERGENS.map((a) => [a]), ["peanut", "tree_nut"], ["shellfish", "egg", "dairy"], [...ALLERGENS]];

  for (const diet of DIETS) {
    it(`agrees with the oracle for every dish and every allergy profile (${diet})`, () => {
      for (const allergies of allergyProfiles) {
        for (const d of facts) {
          expect(judgeDish({ diet, allergens: allergies }, d).ok, `${diet} / ${allergies.join(",") || "none"} / ${d.id}`).toBe(oracle(diet, allergies, d));
        }
      }
    });
  }

  it("never lets an allergen through, whatever the diet (zero tolerance)", () => {
    for (const diet of DIETS) {
      for (const allergen of ALLERGENS) {
        const leaks = facts.filter((d) => d.allergens.includes(allergen) && judgeDish({ diet, allergens: [allergen] }, d).ok);
        expect(leaks).toEqual([]);
      }
    }
  });

  it("reports an allergen block ahead of a diet block (safety first)", () => {
    const d = facts.find((x) => x.vegType === "nonveg" && x.allergens.includes("shellfish"))!;
    const v = judgeDish({ diet: "veg", allergens: ["shellfish"] }, d);
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.kind).toBe("ALLERGEN_BLOCK");
      expect(v.conflicts).toEqual(["shellfish"]);
      expect(v.message).toContain("allergic");
    }
  });

  it("explains each kind of diet block in plain words", () => {
    const meat = facts.find((x) => x.vegType === "nonveg" && x.allergens.length === 0)!;
    const egg = facts.find((x) => x.vegType === "egg" && x.allergens.every((a) => a === "egg"))!;
    const plainVeg = facts.find((x) => x.vegType === "veg" && !x.jainFriendly)!;
    const msg = (diet: Diet, d: DishFacts) => {
      const v = judgeDish({ diet, allergens: [] }, d);
      return v.ok ? "" : v.message;
    };
    expect(msg("veg", meat)).toContain("meat or fish");
    expect(msg("veg", egg)).toContain("egg");
    expect(msg("jain", plainVeg)).toContain("not Jain-friendly");
  });
});
