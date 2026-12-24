import { haversineKm, type Point } from '../tracking/eta.js';

// ---------------- Surge ----------------
// Surge = demand / supply around a restaurant:
//   demand = READY orders still waiting for a rider within the dispatch radius
//   supply = free capacity slots of online riders in the same radius
export type Surge = { level: 'normal' | 'busy' | 'surge'; ratio: number; multiplier: number; demand: number; supply: number };

export function surgeLevel(demand: number, supply: number): Surge {
  const ratio = Math.round((demand / Math.max(supply, 1)) * 100) / 100;
  if (ratio >= 2) return { level: 'surge', ratio, multiplier: 1.5, demand, supply };
  if (ratio >= 1) return { level: 'busy', ratio, multiplier: 1.2, demand, supply };
  return { level: 'normal', ratio, multiplier: 1, demand, supply };
}

// ---------------- Batching ----------------
// Two orders fit on one route when the restaurants are close together and the customers are
// either close together or in roughly the same direction from the restaurant.
function bearingDeg(a: Point, b: Point) {
  const rad = (d: number) => (d * Math.PI) / 180;
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return (Math.atan2(y, x) * 180) / Math.PI;
}

export const BATCH_PICKUP_KM = 1.0;
export const BATCH_DROP_KM = 2.5;
export const BATCH_BEARING_DEG = 30;

export type Trip = { pickup: Point; drop: Point };

export function batchCompatible(existing: Trip, next: Trip) {
  if (haversineKm(existing.pickup, next.pickup) > BATCH_PICKUP_KM) return false;
  if (haversineKm(existing.drop, next.drop) <= BATCH_DROP_KM) return true;
  let diff = Math.abs(bearingDeg(existing.pickup, existing.drop) - bearingDeg(next.pickup, next.drop));
  if (diff > 180) diff = 360 - diff;
  return diff <= BATCH_BEARING_DEG;
}

// ---------------- Ranking ----------------
// Candidates arrive sorted by distance. A rider whose current (not yet picked up) order fits on
// the same route gets a head start worth BATCH_BONUS km, larger during surge, because one
// rider carrying two orders frees another rider for someone else.
export type Candidate = { id: string; distance_km: number };
export type Ranked = Candidate & { score: number; batch_with: string | null };

export function rankCandidates(
  candidates: Candidate[],
  activeByRider: Map<string, (Trip & { orderId: string })[]>,
  next: Trip,
  surge: Surge,
): Ranked[] {
  const bonus = surge.level === 'surge' ? 2.0 : surge.level === 'busy' ? 1.5 : 1.0;
  return candidates
    .map((c) => {
      const match = (activeByRider.get(c.id) ?? []).find((t) => batchCompatible(t, next));
      return { ...c, score: c.distance_km - (match ? bonus : 0), batch_with: match?.orderId ?? null };
    })
    .sort((a, b) => a.score - b.score);
}
