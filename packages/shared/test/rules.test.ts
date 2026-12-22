import { describe, expect, it } from "vitest";
import { allergenConflicts, dietAllowsDish, splitDishName } from "../src/index.js";

describe("dietAllowsDish", () => {
  const veg = { vegType: "veg", jainFriendly: false } as const;
  const jainVeg = { vegType: "veg", jainFriendly: true } as const;
  const egg = { vegType: "egg", jainFriendly: false } as const;
  const nonveg = { vegType: "nonveg", jainFriendly: false } as const;

  it("veg accepts only veg dishes (egg dishes are excluded)", () => {
    expect(dietAllowsDish("veg", veg)).toBe(true);
    expect(dietAllowsDish("veg", jainVeg)).toBe(true);
    expect(dietAllowsDish("veg", egg)).toBe(false);
    expect(dietAllowsDish("veg", nonveg)).toBe(false);
  });

  it("eggetarian accepts veg and egg", () => {
    expect(dietAllowsDish("eggetarian", veg)).toBe(true);
    expect(dietAllowsDish("eggetarian", egg)).toBe(true);
    expect(dietAllowsDish("eggetarian", nonveg)).toBe(false);
  });

  it("jain accepts only jain-friendly veg dishes", () => {
    expect(dietAllowsDish("jain", jainVeg)).toBe(true);
    expect(dietAllowsDish("jain", veg)).toBe(false);
    expect(dietAllowsDish("jain", egg)).toBe(false);
    expect(dietAllowsDish("jain", nonveg)).toBe(false);
  });

  it("nonveg accepts everything", () => {
    for (const d of [veg, jainVeg, egg, nonveg]) expect(dietAllowsDish("nonveg", d)).toBe(true);
  });
});

describe("allergenConflicts", () => {
  it("returns only the overlapping allergens", () => {
    expect(allergenConflicts(["peanut", "soy"], ["soy", "dairy"])).toEqual(["soy"]);
  });
  it("is empty when there is no overlap or no allergies", () => {
    expect(allergenConflicts(["peanut"], ["dairy"])).toEqual([]);
    expect(allergenConflicts([], ["dairy", "egg"])).toEqual([]);
  });
});

describe("splitDishName", () => {
  it("strips a trailing size variant", () => {
    expect(splitDishName("Prawn Curry (Large)")).toEqual({ baseName: "Prawn Curry", variant: "Large" });
    expect(splitDishName("Egg Fried Rice (Combo)")).toEqual({ baseName: "Egg Fried Rice", variant: "Combo" });
  });
  it("leaves plain names alone", () => {
    expect(splitDishName("Idli Sambar")).toEqual({ baseName: "Idli Sambar", variant: null });
  });
  it("keeps other brackets as part of the base name", () => {
    expect(splitDishName("Fish Curry (Coastal)")).toEqual({ baseName: "Fish Curry (Coastal)", variant: null });
    expect(splitDishName("Fish Curry (Coastal) (Special)")).toEqual({
      baseName: "Fish Curry (Coastal)",
      variant: "Special",
    });
  });
});
