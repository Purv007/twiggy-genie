import { describe, expect, it } from "vitest";
import {
  deliveryEtaMinutes,
  haversineKm,
  normalizeAllergens,
  normalizeCity,
  normalizeDiet,
  travelMinutes,
} from "../src/index.js";

describe("geo", () => {
  it("haversine: Bengaluru centre to MG Road is a few km, same point is zero", () => {
    expect(haversineKm(12.9716, 77.5946, 12.9716, 77.5946)).toBe(0);
    const d = haversineKm(12.9716, 77.5946, 12.9759, 77.6050);
    expect(d).toBeGreaterThan(0.8);
    expect(d).toBeLessThan(1.6);
  });
  it("Mumbai to Pune is roughly 120 km", () => {
    const d = haversineKm(19.076, 72.8777, 18.5204, 73.8567);
    expect(d).toBeGreaterThan(115);
    expect(d).toBeLessThan(125);
  });
  it("travel time has a floor and scales with distance", () => {
    expect(travelMinutes(0)).toBe(3);
    expect(travelMinutes(0.2)).toBe(3);
    // 5 km * 1.3 / 25 km/h = 15.6 min -> 16
    expect(travelMinutes(5)).toBe(16);
  });
  it("ETA = prep + travel", () => {
    expect(deliveryEtaMinutes(20, 5)).toBe(36);
  });
});

describe("normalizeCity / normalizeDiet", () => {
  it("maps common spellings", () => {
    expect(normalizeCity("Bangalore")).toBe("Bengaluru");
    expect(normalizeCity("  mumbai ")).toBe("Mumbai");
    expect(normalizeCity("New Delhi")).toBe("Delhi");
    expect(normalizeCity("Atlantis")).toBeNull();
    expect(normalizeDiet("Non-Veg")).toBe("nonveg");
    expect(normalizeDiet("vegetarian")).toBe("veg");
    expect(normalizeDiet("keto")).toBeNull();
  });
});

describe("normalizeAllergens", () => {
  it("maps aliases and de-duplicates", () => {
    expect(normalizeAllergens(["Peanuts", "peanut", "Milk"]).allergens).toEqual(["dairy", "peanut"]);
  });
  it("expands ambiguous 'nuts' to every nut allergen (safe side)", () => {
    expect(normalizeAllergens(["nuts"]).allergens).toEqual(["peanut", "tree_nut"]);
  });
  it("reports unknown values instead of guessing", () => {
    const r = normalizeAllergens(["sesame", "soy"]);
    expect(r.allergens).toEqual(["soy"]);
    expect(r.unknown).toEqual(["sesame"]);
  });
});
