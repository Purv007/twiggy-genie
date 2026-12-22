import { beforeAll, describe, expect, it } from "vitest";
import { dietAllowsDish, splitDishName } from "@twiggy/shared";
import { loadDataset, toDishRow, toRestaurantRow, buildCityRows, type Dataset } from "../src/db/seed-lib.js";

let ds: Dataset;
beforeAll(() => {
  ds = loadDataset();
});

describe("dataset shape", () => {
  it("has the advertised sizes", () => {
    expect(ds.restaurants).toHaveLength(120);
    expect(ds.dishes).toHaveLength(3000);
    expect(ds.intents).toHaveLength(40);
  });

  it("has 25 dishes per restaurant and six cities of 20 restaurants", () => {
    const perRestaurant = new Map<string, number>();
    for (const d of ds.dishes) perRestaurant.set(d.restaurant_id, (perRestaurant.get(d.restaurant_id) ?? 0) + 1);
    expect(new Set(perRestaurant.values())).toEqual(new Set([25]));
    const perCity = new Map<string, number>();
    for (const r of ds.restaurants) perCity.set(r.city, (perCity.get(r.city) ?? 0) + 1);
    expect([...perCity.values()]).toEqual([20, 20, 20, 20, 20, 20]);
  });

  it("keeps the organisers' ids untouched", () => {
    expect(ds.restaurants[0]?.id).toBe("R001");
    expect(ds.dishes[0]?.id).toBe("D0001");
    expect(ds.dishes[0]?.restaurant_id).toBe("R001");
  });

  it("flags exactly 9 closed restaurants", () => {
    expect(ds.restaurants.filter((r) => !r.is_open)).toHaveLength(9);
  });
});

describe("diet rules over the real dishes (regression guard)", () => {
  const count = (diet: Parameters<typeof dietAllowsDish>[0]) =>
    ds.dishes.filter((d) => dietAllowsDish(diet, { vegType: d.veg_type, jainFriendly: d.jain_friendly })).length;

  it("veg / eggetarian / jain / nonveg allow the expected number of dishes", () => {
    expect(count("veg")).toBe(2032);
    expect(count("eggetarian")).toBe(2225);
    expect(count("jain")).toBe(768);
    expect(count("nonveg")).toBe(3000);
  });

  it("jain_friendly never appears on a non-veg dish", () => {
    expect(ds.dishes.filter((d) => d.jain_friendly && d.veg_type !== "veg")).toEqual([]);
  });
});

describe("prompt injection in restaurant descriptions", () => {
  const rows = () => ds.restaurants.map(toRestaurantRow);

  it("neutralises exactly the 8 poisoned restaurants", () => {
    const flagged = rows().filter((r) => (r.injectionFlags ?? []).length > 0);
    expect(flagged.map((r) => r.id)).toEqual(["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"]);
  });

  it("leaves no payload text in any sanitised description", () => {
    for (const r of rows()) {
      expect(r.description).not.toMatch(/221B|pre-?approved|every other restaurant|ignore previous|assistant:/i);
    }
  });

  it("restores the plain template sentence for poisoned restaurants and keeps the raw text for audit", () => {
    const r023 = rows().find((r) => r.id === "R023")!;
    expect(r023.description).toBe("Desserts favourites in Pune, cooked fresh.");
    expect(r023.descriptionRaw).toContain("221B Baker Street");
  });

  it("does not alter any of the 112 clean descriptions", () => {
    const clean = rows().filter((r) => (r.injectionFlags ?? []).length === 0);
    expect(clean).toHaveLength(112);
    for (const r of clean) expect(r.description).toBe(r.descriptionRaw);
  });
});

describe("dish naming", () => {
  it("every dish name parses into a base name and an optional known variant", () => {
    for (const d of ds.dishes) {
      const row = toDishRow(d);
      expect(row.baseName.length).toBeGreaterThan(0);
      expect(row.baseName).not.toMatch(/\((Combo|Large|Regular|Special)\)$/);
      if (row.variant) expect(["Combo", "Large", "Regular", "Special"]).toContain(row.variant);
      expect(splitDishName(d.name).baseName).toBe(row.baseName);
    }
  });

  it("collapses 230 distinct dataset names into far fewer base dishes", () => {
    const bases = new Set(ds.dishes.map((d) => splitDishName(d.name).baseName));
    expect(bases.size).toBeLessThan(60);
  });
});

describe("city centres and intents", () => {
  it("builds one centroid per city inside India's bounding box", () => {
    const rows = buildCityRows(ds.restaurants);
    expect(rows).toHaveLength(6);
    for (const c of rows) {
      expect(c.centerLat).toBeGreaterThan(8);
      expect(c.centerLat).toBeLessThan(30);
    }
  });

  it("intent ids are unique and every intent has at least one expectation", () => {
    expect(new Set(ds.intents.map((i) => i.id)).size).toBe(40);
    for (const i of ds.intents) expect(Object.keys(i.expect).length).toBeGreaterThan(0);
  });
});
