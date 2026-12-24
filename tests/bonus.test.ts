import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { auth, setupApp, teardown } from './helpers.js';
import { pool } from '../src/lib/db.js';
import { updateLocation } from '../src/modules/riders/locationStore.js';
import { acceptOffer, createOfferForOrder } from '../src/modules/dispatch/service.js';
import { batchCompatible, rankCandidates, surgeLevel } from '../src/modules/dispatch/surge.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await setupApp();
});
afterAll(() => teardown(app));

const P = { lat: 20, lng: 80 };
const km = (n: number) => n / 111; // degrees of latitude

describe('surge and batching rules (pure)', () => {
  it('grades demand against supply', () => {
    expect(surgeLevel(1, 4).level).toBe('normal');
    expect(surgeLevel(4, 3).level).toBe('busy');
    expect(surgeLevel(10, 3)).toMatchObject({ level: 'surge', multiplier: 1.5 });
    expect(surgeLevel(3, 0).level).toBe('surge'); // no free riders at all
  });

  it('batches only orders from nearby restaurants going the same way', () => {
    const a = { pickup: P, drop: { lat: P.lat + km(3), lng: P.lng } };
    const sameWay = { pickup: { lat: P.lat + km(0.3), lng: P.lng }, drop: { lat: P.lat + km(4), lng: P.lng + km(0.2) } };
    const opposite = { pickup: P, drop: { lat: P.lat - km(3), lng: P.lng } };
    const farRestaurant = { pickup: { lat: P.lat + km(3), lng: P.lng }, drop: a.drop };
    expect(batchCompatible(a, sameWay)).toBe(true);
    expect(batchCompatible(a, opposite)).toBe(false);
    expect(batchCompatible(a, farRestaurant)).toBe(false);
  });

  it('ranks a rider already on the route ahead of a slightly nearer free rider', () => {
    const trip = { pickup: P, drop: { lat: P.lat + km(3), lng: P.lng } };
    const ranked = rankCandidates(
      [
        { id: 'free', distance_km: 0.4 },
        { id: 'onRoute', distance_km: 1.2 },
      ],
      new Map([['onRoute', [{ orderId: 'o1', ...trip }]]]),
      trip,
      surgeLevel(0, 5),
    );
    expect(ranked[0]).toMatchObject({ id: 'onRoute', batch_with: 'o1' });
  });
});

describe('batching and surge through real dispatch', () => {
  async function world(riders: number, center: { lat: number; lng: number }, capacity = 2) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders, restaurants: 1, customers: 1, near: center, rider_capacity: capacity },
    });
    const a = res.json();
    const r = await pool.query('SELECT lat, lng FROM restaurants WHERE user_id = $1', [a.restaurants[0].id]);
    return { ...a, pickup: { lat: r.rows[0].lat, lng: r.rows[0].lng } };
  }
  let n = 0;
  async function readyOrder(w: any, drop: { lat: number; lng: number }) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...auth(w.customers[0].token), 'idempotency-key': `b-${n++}` },
      payload: { restaurant_id: w.restaurants[0].id, total: 100, dropoff: drop },
    });
    const id = res.json().id;
    await pool.query("UPDATE orders SET status = 'READY', payment_status = 'PAID' WHERE id = $1", [id]);
    return id as string;
  }

  it('gives a second order on the same route to the rider who already has the first', async () => {
    const w = await world(2, { lat: 21, lng: 81 });
    const [onRoute, free] = w.riders;
    const drop1 = { lat: w.pickup.lat + km(3), lng: w.pickup.lng };
    // First order: only the "on route" rider is nearby.
    await updateLocation(onRoute.id, { lat: w.pickup.lat + km(1.2), lng: w.pickup.lng });
    await updateLocation(free.id, { lat: w.pickup.lat + km(40), lng: w.pickup.lng });
    const o1 = await readyOrder(w, drop1);
    const first = await createOfferForOrder(o1);
    if (first.status !== 'offered') throw new Error('expected offer');
    await acceptOffer(onRoute.id, first.offer.id);

    // Now a free rider stands closer to the restaurant, but the new order goes the same way.
    await updateLocation(free.id, { lat: w.pickup.lat + km(0.4), lng: w.pickup.lng });
    const o2 = await readyOrder(w, { lat: drop1.lat + km(0.5), lng: drop1.lng });
    const second = await createOfferForOrder(o2);
    expect(second.status === 'offered' && second.offer.rider_id).toBe(onRoute.id);
    expect(second.status === 'offered' && (second.offer as any).batch_with).toBe(o1);

    const offers = await app.inject({ method: 'GET', url: `/api/riders/${onRoute.id}/offers`, headers: auth(onRoute.token) });
    expect(offers.json().offers[0].batch_with).toBe(o1);
  });

  it('reports surge when READY orders outnumber free riders', async () => {
    const w = await world(1, { lat: 22, lng: 82 }, 2);
    await updateLocation(w.riders[0].id, w.pickup);
    for (let i = 0; i < 5; i++) await readyOrder(w, { lat: w.pickup.lat + km(2), lng: w.pickup.lng });
    const res = await app.inject({
      method: 'GET',
      url: `/api/surge?lat=${w.pickup.lat}&lng=${w.pickup.lng}`,
      headers: auth(w.customers[0].token),
    });
    expect(res.json()).toMatchObject({ level: 'surge', demand: 5, supply: 2, multiplier: 1.5 });
  });
});

describe('rate limiting', () => {
  it('limits AI support to 10 questions a minute per user, with a clear 429', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 0, restaurants: 0, customers: 1, near: { lat: 23, lng: 83 } },
    });
    const token = res.json().customers[0].token;
    // The limiter counts per calendar minute; start well inside a minute so the window cannot reset mid-test.
    if (Date.now() % 60_000 > 50_000) await new Promise((r) => setTimeout(r, 60_000 - (Date.now() % 60_000) + 200));
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/support/ask', headers: auth(token), payload: { question: 'where is my order?' } });
      codes.push(r.statusCode);
      if (r.statusCode === 429) {
        expect(r.json().error.code).toBe('RATE_LIMITED');
        expect(r.headers['retry-after']).toBeDefined();
      }
    }
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes[10]).toBe(429);
  });

  it('never limits health checks', async () => {
    for (let i = 0; i < 50; i++) {
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    }
  });
});
