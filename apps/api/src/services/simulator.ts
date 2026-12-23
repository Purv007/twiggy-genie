import { ORDER_STATUSES, type OrderStatus } from "@twiggy/shared";

/**
 * Order lifecycle simulator: PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED.
 *
 * There are no in-memory timers. When an order is placed we store the moment each stage is DUE, and
 * the status at any instant is derived from those timestamps. So the simulation survives restarts and
 * sleeping free hosts, gives the same answer on every instance, and is trivial to test.
 */

export interface SimConfig {
  /** simulated minutes per real minute */
  timeScale: number;
}

export interface Schedule {
  acceptDueAt: Date;
  prepareDueAt: Date;
  dispatchDueAt: Date;
  deliverDueAt: Date;
}

/**
 * Stage times in simulated minutes after placing:
 *  accepted ~8% of the ETA, preparing ~18%, out for delivery when prep ends, delivered at the ETA.
 * Gaps are forced to be at least 0.5 simulated minutes so the order is strictly increasing.
 */
export function stageMinutes(prepMinutes: number, etaMinutes: number) {
  const accept = Math.max(0.5, 0.08 * etaMinutes);
  const prepare = Math.max(accept + 0.5, 0.18 * etaMinutes);
  const dispatch = Math.min(Math.max(prepare + 0.5, prepMinutes), etaMinutes - 0.5);
  const deliver = Math.max(dispatch + 0.5, etaMinutes);
  return { accept, prepare, dispatch, deliver };
}

export function buildSchedule(placedAt: Date, prepMinutes: number, etaMinutes: number, sim: SimConfig): Schedule {
  const m = stageMinutes(prepMinutes, etaMinutes);
  const at = (simMinutes: number) => new Date(placedAt.getTime() + (simMinutes * 60_000) / sim.timeScale);
  return {
    acceptDueAt: at(m.accept),
    prepareDueAt: at(m.prepare),
    dispatchDueAt: at(m.dispatch),
    deliverDueAt: at(m.deliver),
  };
}

export interface OrderClock extends Schedule {
  cancelledAt: Date | null;
}

export function deriveStatus(o: OrderClock, now: Date): OrderStatus {
  if (o.cancelledAt) return "CANCELLED";
  const t = now.getTime();
  if (t >= o.deliverDueAt.getTime()) return "DELIVERED";
  if (t >= o.dispatchDueAt.getTime()) return "OUT_FOR_DELIVERY";
  if (t >= o.prepareDueAt.getTime()) return "PREPARING";
  if (t >= o.acceptDueAt.getTime()) return "ACCEPTED";
  return "PLACED";
}

/** Simulated minutes until delivery (0 once delivered or cancelled). */
export function remainingSimMinutes(o: OrderClock, now: Date, sim: SimConfig): number {
  if (o.cancelledAt) return 0;
  const realMs = o.deliverDueAt.getTime() - now.getTime();
  return Math.max(0, Math.ceil((realMs / 60_000) * sim.timeScale));
}

export interface TimelineEntry {
  status: OrderStatus;
  at: string;
  reached: boolean;
}

export function buildTimeline(o: OrderClock & { placedAt: Date }, now: Date): TimelineEntry[] {
  const t = now.getTime();
  const stages: [OrderStatus, Date][] = [
    ["PLACED", o.placedAt],
    ["ACCEPTED", o.acceptDueAt],
    ["PREPARING", o.prepareDueAt],
    ["OUT_FOR_DELIVERY", o.dispatchDueAt],
    ["DELIVERED", o.deliverDueAt],
  ];
  if (o.cancelledAt) {
    const cut = o.cancelledAt.getTime();
    return [
      ...stages.filter(([, at]) => at.getTime() <= cut).map(([status, at]) => ({ status, at: at.toISOString(), reached: true })),
      { status: "CANCELLED" as OrderStatus, at: o.cancelledAt.toISOString(), reached: true },
    ];
  }
  return stages.map(([status, at]) => ({ status, at: at.toISOString(), reached: t >= at.getTime() }));
}

export const STATUS_ORDER: readonly OrderStatus[] = ORDER_STATUSES;
