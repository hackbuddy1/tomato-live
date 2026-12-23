// Delay classification for ops. Deterministic rules over the order's own event timeline, so every
// label can be traced back to timestamps in the database (no model guessing). The AI support bot
// reuses the same result to explain "why is my order late?".
import { haversineKm, travelMin } from '../tracking/eta.js';

export const PROMISE_MIN = 40; // promised delivery window from order time

export type TimelineEvent = { type: string; created_at: Date; data?: Record<string, unknown> };

export type DelayInput = {
  status: string;
  created_at: Date;
  pickup: { lat: number; lng: number };
  drop: { lat: number; lng: number };
  events: TimelineEvent[];
  riderOnline: boolean | null; // null when no rider is assigned
  etaAt: string | null;
  now: Date;
};

export type DelayResult = {
  is_late: boolean;
  minutes_late: number;
  promised_by: string;
  stage: string;
  reason_code: string;
  reason: string;
  stage_minutes: Record<string, number>;
};

export const REASONS: Record<string, string> = {
  ON_TRACK: 'The order is moving normally.',
  PAYMENT_PENDING: 'Payment has not been confirmed yet, so the restaurant cannot start.',
  KITCHEN_DELAY: 'The restaurant is taking longer than usual to prepare the food.',
  NO_RIDERS_NEARBY: 'No delivery partner is free near the restaurant right now.',
  RIDERS_DECLINING: 'Nearby delivery partners have not accepted the order yet, so it is being offered to others.',
  DISPATCH_SLOW: 'Finding a delivery partner is taking longer than usual.',
  RIDER_SLOW_TO_RESTAURANT: 'The delivery partner is taking longer than expected to reach the restaurant.',
  RIDER_OFFLINE: "The delivery partner's location has not updated recently.",
  SLOW_DELIVERY: 'The delivery partner is taking longer than expected to reach you.',
};

const mins = (a: Date, b: Date) => Math.max(0, (b.getTime() - a.getTime()) / 60000);
const firstAt = (ev: TimelineEvent[], type: string) => ev.find((e) => e.type === type)?.created_at ?? null;

export function classifyDelay(i: DelayInput): DelayResult {
  const ev = i.events;
  const paidAt = firstAt(ev, 'PAYMENT_SUCCEEDED');
  const acceptedAt = firstAt(ev, 'STATUS_ACCEPTED');
  const readyAt = firstAt(ev, 'STATUS_READY');
  const assignedAt = firstAt(ev, 'RIDER_ASSIGNED');
  const pickedAt = firstAt(ev, 'STATUS_PICKED_UP');
  const deliveredAt = firstAt(ev, 'STATUS_DELIVERED');
  const end = deliveredAt ?? i.now;

  // How long each stage took (or has taken so far), and how long it should take.
  const expectedTransit = travelMin(haversineKm(i.pickup, i.drop)) * 1.5 + 5;
  const stages: { key: string; start: Date | null; stop: Date | null; limit: number }[] = [
    { key: 'payment', start: i.created_at, stop: paidAt, limit: 5 },
    { key: 'kitchen', start: acceptedAt, stop: readyAt, limit: 20 },
    { key: 'dispatch', start: readyAt, stop: assignedAt, limit: 5 },
    { key: 'pickup', start: assignedAt, stop: pickedAt, limit: 15 },
    { key: 'transit', start: pickedAt, stop: deliveredAt, limit: expectedTransit },
  ];
  // A stage with no end event is still over if any later stage has started (for example an
  // order moved on by ops), so only the latest started stage can be open.
  stages.forEach((s, idx) => {
    if (s.stop) return;
    const later = stages.slice(idx + 1).find((x) => x.start);
    if (later) s.stop = later.start;
  });
  const stage_minutes: Record<string, number> = {};
  let worst: { key: string; ratio: number } | null = null;
  let current = 'done';
  for (const s of stages) {
    if (!s.start) continue;
    const took = mins(s.start, s.stop ?? end);
    stage_minutes[s.key] = Math.round(took * 10) / 10;
    if (!s.stop && !deliveredAt) current = s.key;
    const ratio = took / s.limit;
    if (ratio > 1 && (!worst || ratio > worst.ratio)) worst = { key: s.key, ratio };
  }
  if (i.status === 'CANCELLED') current = 'cancelled';

  let code = 'ON_TRACK';
  if (worst) {
    const offersEnded = ev.filter((e) => e.type === 'OFFER_EXPIRED' || e.type === 'OFFER_REJECTED').length;
    const noRider = ev.some((e) => e.type === 'NO_RIDER_AVAILABLE');
    code = {
      payment: 'PAYMENT_PENDING',
      kitchen: 'KITCHEN_DELAY',
      dispatch: offersEnded >= 2 ? 'RIDERS_DECLINING' : noRider ? 'NO_RIDERS_NEARBY' : 'DISPATCH_SLOW',
      pickup: i.riderOnline === false ? 'RIDER_OFFLINE' : 'RIDER_SLOW_TO_RESTAURANT',
      transit: i.riderOnline === false ? 'RIDER_OFFLINE' : 'SLOW_DELIVERY',
    }[worst.key]!;
  }

  const promised = new Date(i.created_at.getTime() + PROMISE_MIN * 60000);
  const finish = deliveredAt ?? (i.etaAt ? new Date(i.etaAt) : i.now);
  const minutesLate = i.status === 'CANCELLED' ? 0 : Math.max(0, Math.ceil(mins(promised, finish)));
  return {
    is_late: minutesLate > 0,
    minutes_late: minutesLate,
    promised_by: promised.toISOString(),
    stage: current,
    reason_code: code,
    reason: REASONS[code],
    stage_minutes,
  };
}
