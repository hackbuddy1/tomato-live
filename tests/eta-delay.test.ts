import { describe, expect, it } from 'vitest';
import { estimateEta, haversineKm, travelMin } from '../src/modules/tracking/eta.js';
import { classifyDelay, type TimelineEvent } from '../src/modules/support/delay.js';

const pickup = { lat: 12.97, lng: 77.59 };
const drop = { lat: 12.97 + 3 / 111, lng: 77.59 }; // 3 km north
const now = new Date('2026-12-22T10:00:00Z');
const ago = (min: number) => new Date(now.getTime() - min * 60000);

describe('ETA', () => {
  it('haversine is about right for 3 km', () => {
    expect(haversineKm(pickup, drop)).toBeCloseTo(3, 1);
  });

  it('counts down as the rider gets closer to the customer', () => {
    const far = estimateEta({ status: 'PICKED_UP', now, pickup, drop, riderAssigned: true, rider: { ...pickup } });
    const near = estimateEta({ status: 'PICKED_UP', now, pickup, drop, riderAssigned: true, rider: { lat: drop.lat - 0.5 / 111, lng: drop.lng } });
    expect(far.eta_minutes!).toBeGreaterThan(near.eta_minutes!);
    expect(far.eta_minutes).toBe(Math.ceil(travelMin(3))); // 3 km x 1.3 at 20 km/h = 11.7 -> 12 min
  });

  it('uses the rider speed when it is plausible, and ignores nonsense', () => {
    const fast = estimateEta({ status: 'PICKED_UP', now, pickup, drop, riderAssigned: true, rider: { ...pickup, speed: 10 } });
    const junk = estimateEta({ status: 'PICKED_UP', now, pickup, drop, riderAssigned: true, rider: { ...pickup, speed: 90 } });
    expect(fast.eta_minutes!).toBeLessThan(junk.eta_minutes!);
  });

  it('adds kitchen time while the order is being prepared', () => {
    const cooking = estimateEta({ status: 'ACCEPTED', now, pickup, drop, riderAssigned: false, acceptedAt: ago(5) });
    const ready = estimateEta({ status: 'READY', now, pickup, drop, riderAssigned: false });
    expect(cooking.eta_minutes!).toBeGreaterThan(ready.eta_minutes!);
    expect(cooking.phase).toBe('being prepared');
  });

  it('has no ETA before payment or after cancellation', () => {
    expect(estimateEta({ status: 'PLACED', now, pickup, drop, riderAssigned: false }).eta_minutes).toBeNull();
    expect(estimateEta({ status: 'CANCELLED', now, pickup, drop, riderAssigned: false }).eta_minutes).toBeNull();
  });
});

const base = (events: TimelineEvent[], extra: Partial<Parameters<typeof classifyDelay>[0]> = {}) =>
  classifyDelay({ status: 'READY', created_at: ago(30), pickup, drop, events, riderOnline: null, etaAt: null, now, ...extra });
const e = (type: string, minAgo: number): TimelineEvent => ({ type, created_at: ago(minAgo) });

describe('delay classification', () => {
  it('says ON_TRACK when every stage is within its limit', () => {
    const r = base([e('PAYMENT_SUCCEEDED', 29), e('STATUS_ACCEPTED', 29), e('STATUS_READY', 12), e('RIDER_ASSIGNED', 10)], { status: 'READY' });
    expect(r.reason_code).toBe('ON_TRACK');
  });

  it('blames the kitchen when cooking runs long', () => {
    const r = base([e('PAYMENT_SUCCEEDED', 29), e('STATUS_ACCEPTED', 29)], { status: 'ACCEPTED' });
    expect(r.reason_code).toBe('KITCHEN_DELAY');
    expect(r.stage).toBe('kitchen');
  });

  it('separates "riders keep declining" from "nobody nearby"', () => {
    const declining = base([e('PAYMENT_SUCCEEDED', 29), e('STATUS_ACCEPTED', 29), e('STATUS_READY', 15), e('OFFER_EXPIRED', 13), e('OFFER_REJECTED', 11)]);
    const nobody = base([e('PAYMENT_SUCCEEDED', 29), e('STATUS_ACCEPTED', 29), e('STATUS_READY', 15), e('NO_RIDER_AVAILABLE', 14)]);
    expect(declining.reason_code).toBe('RIDERS_DECLINING');
    expect(nobody.reason_code).toBe('NO_RIDERS_NEARBY');
  });

  it('flags a silent rider as RIDER_OFFLINE', () => {
    const r = base(
      [e('PAYMENT_SUCCEEDED', 59), e('STATUS_ACCEPTED', 59), e('STATUS_READY', 45), e('RIDER_ASSIGNED', 44), e('STATUS_PICKED_UP', 40)],
      { status: 'PICKED_UP', created_at: ago(60), riderOnline: false },
    );
    expect(r.reason_code).toBe('RIDER_OFFLINE');
    expect(r.is_late).toBe(true);
    expect(r.minutes_late).toBe(20);
  });
});
