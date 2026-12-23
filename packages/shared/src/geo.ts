import { DELIVERY } from "./constants.js";

const EARTH_RADIUS_KM = 6371;
const rad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance between two points, in kilometres. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Minutes on the road for a straight-line distance (road factor, average speed, minimum floor). */
export function travelMinutes(distanceKm: number): number {
  const raw = ((distanceKm * DELIVERY.ROAD_FACTOR) / DELIVERY.SPEED_KMH) * 60;
  return Math.max(DELIVERY.MIN_TRAVEL_MINUTES, Math.ceil(raw));
}

/** Delivery ETA in minutes = prep time + travel time. */
export function deliveryEtaMinutes(prepMinutes: number, distanceKm: number): number {
  return prepMinutes + travelMinutes(distanceKm);
}

export const round1 = (n: number) => Math.round(n * 10) / 10;
