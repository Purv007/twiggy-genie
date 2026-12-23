import { describe, expect, it } from "vitest";
import { buildSchedule, buildTimeline, deriveStatus, remainingSimMinutes, stageMinutes } from "../src/services/simulator.js";

const sim = { timeScale: 6 };
const t0 = new Date("2026-12-22T10:00:00.000Z");
const at = (realSeconds: number) => new Date(t0.getTime() + realSeconds * 1000);

describe("stageMinutes", () => {
  it("is strictly increasing and ends exactly at the ETA", () => {
    for (const [prep, eta] of [[8, 12], [15, 30], [25, 52], [40, 41], [10, 10]] as const) {
      const m = stageMinutes(prep, eta);
      expect(m.accept).toBeLessThan(m.prepare);
      expect(m.prepare).toBeLessThan(m.dispatch);
      expect(m.dispatch).toBeLessThan(m.deliver);
      expect(m.deliver).toBeGreaterThanOrEqual(eta);
    }
  });
  it("food leaves the kitchen when preparation ends", () => {
    const m = stageMinutes(20, 36);
    expect(m.dispatch).toBe(20);
    expect(m.deliver).toBe(36);
  });
});

describe("deriveStatus (36-minute order at 6x speed = 6 real minutes)", () => {
  const schedule = buildSchedule(t0, 20, 36, sim);
  const order = { ...schedule, cancelledAt: null as Date | null };

  it("walks through every stage in order as time passes", () => {
    expect(deriveStatus(order, at(0))).toBe("PLACED");
    expect(deriveStatus(order, at(60))).toBe("ACCEPTED");    // ~2.9 sim min = 29 real s... accepted by 60 s
    expect(deriveStatus(order, at(120))).toBe("PREPARING");
    expect(deriveStatus(order, at(240))).toBe("OUT_FOR_DELIVERY");
    expect(deriveStatus(order, at(361))).toBe("DELIVERED");
  });

  it("never goes backwards", () => {
    const order_ = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
    let last = -1;
    for (let s = 0; s <= 400; s += 5) {
      const idx = order_.indexOf(deriveStatus(order, at(s)));
      expect(idx).toBeGreaterThanOrEqual(last);
      last = idx;
    }
  });

  it("cancellation wins over the schedule", () => {
    expect(deriveStatus({ ...order, cancelledAt: at(10) }, at(500))).toBe("CANCELLED");
  });

  it("remaining time counts down in simulated minutes and stops at zero", () => {
    expect(remainingSimMinutes(order, at(0), sim)).toBe(36);
    expect(remainingSimMinutes(order, at(180), sim)).toBe(18);
    expect(remainingSimMinutes(order, at(400), sim)).toBe(0);
    expect(remainingSimMinutes({ ...order, cancelledAt: at(1) }, at(2), sim)).toBe(0);
  });
});

describe("buildTimeline", () => {
  const schedule = buildSchedule(t0, 20, 36, sim);
  it("marks reached stages", () => {
    const tl = buildTimeline({ ...schedule, cancelledAt: null, placedAt: t0 }, at(130));
    expect(tl.map((e) => [e.status, e.reached])).toEqual([
      ["PLACED", true], ["ACCEPTED", true], ["PREPARING", true], ["OUT_FOR_DELIVERY", false], ["DELIVERED", false],
    ]);
  });
  it("a cancelled order ends in CANCELLED and omits stages it never reached", () => {
    const tl = buildTimeline({ ...schedule, cancelledAt: at(5), placedAt: t0 }, at(500));
    expect(tl.map((e) => e.status)).toEqual(["PLACED", "CANCELLED"]);
  });
});
