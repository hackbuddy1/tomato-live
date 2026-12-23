// ETA model. Simple, explainable, and updated on every rider ping:
//   travel minutes = straight-line distance x ROAD_FACTOR / speed
// Straight-line (haversine) distance underestimates real roads, so we multiply by 1.3, a common
// rule of thumb for city grids. Speed comes from the rider's own pings when they are moving,
// otherwise a city default of 20 km/h. Each phase of the order adds what is still left to do.
export const ROAD_FACTOR = 1.3;
export const DEFAULT_SPEED_KMH = 20;
export const PREP_MIN = 15; // expected kitchen time after the order is accepted
export const HANDOVER_MIN = 2; // rider parks, collects the food
export const DISPATCH_MIN = 1; // time to find and confirm a rider
export const TYPICAL_APPROACH_KM = 2; // rider to restaurant, before we know which rider

export type Point = { lat: number; lng: number };

export function haversineKm(a: Point, b: Point) {
  const R = 6371;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Use the rider's measured speed only when it is plausible for a moving bike in a city.
export function effectiveSpeedKmh(speedMps?: number) {
  if (speedMps === undefined) return DEFAULT_SPEED_KMH;
  const kmh = speedMps * 3.6;
  return kmh >= 8 && kmh <= 45 ? kmh : DEFAULT_SPEED_KMH;
}

export const travelMin = (km: number, speedKmh = DEFAULT_SPEED_KMH) => ((km * ROAD_FACTOR) / speedKmh) * 60;

export type EtaInput = {
  status: string;
  now: Date;
  pickup: Point;
  drop: Point;
  acceptedAt?: Date | null;
  rider?: (Point & { speed?: number }) | null; // live location of the assigned rider
  riderAssigned: boolean;
};

export type Eta = {
  eta_minutes: number | null;
  eta_at: string | null;
  phase: string;
  breakdown?: Record<string, number>;
};

export function estimateEta(i: EtaInput): Eta {
  const done = (phase: string): Eta => ({ eta_minutes: null, eta_at: null, phase });
  if (i.status === 'DELIVERED') return { eta_minutes: 0, eta_at: i.now.toISOString(), phase: 'delivered' };
  if (i.status === 'CANCELLED') return done('cancelled');
  if (i.status === 'PLACED') return done('awaiting payment');

  const speed = effectiveSpeedKmh(i.rider?.speed);
  const trip = travelMin(haversineKm(i.pickup, i.drop));
  const b: Record<string, number> = {};

  if (i.status === 'PICKED_UP') {
    b.to_customer = i.rider ? travelMin(haversineKm(i.rider, i.drop), speed) : trip;
  } else {
    if (i.status === 'ACCEPTED') {
      const sinceAccept = i.acceptedAt ? (i.now.getTime() - i.acceptedAt.getTime()) / 60000 : 0;
      b.kitchen = Math.max(2, PREP_MIN - sinceAccept);
    }
    if (i.riderAssigned && i.rider) {
      b.rider_to_restaurant = travelMin(haversineKm(i.rider, i.pickup), speed);
    } else {
      b.finding_rider = DISPATCH_MIN;
      b.rider_to_restaurant = travelMin(TYPICAL_APPROACH_KM);
    }
    // If the food is not ready yet, the rider's approach overlaps the cooking time.
    if (b.kitchen !== undefined) {
      const wait = Math.max(b.kitchen, (b.finding_rider ?? 0) + b.rider_to_restaurant);
      b.kitchen = wait;
      delete b.finding_rider;
      delete b.rider_to_restaurant;
    }
    b.handover = HANDOVER_MIN;
    b.to_customer = trip;
  }

  const total = Object.values(b).reduce((s, x) => s + x, 0);
  const minutes = Math.max(1, Math.ceil(total));
  const phase =
    i.status === 'PICKED_UP' ? 'on the way to you' : i.status === 'ACCEPTED' ? 'being prepared' : i.riderAssigned ? 'rider heading to restaurant' : 'finding a rider';
  for (const k of Object.keys(b)) b[k] = Math.round(b[k] * 10) / 10;
  return { eta_minutes: minutes, eta_at: new Date(i.now.getTime() + minutes * 60000).toISOString(), phase, breakdown: b };
}
