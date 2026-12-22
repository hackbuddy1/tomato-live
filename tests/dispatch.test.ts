import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { auth, setupApp, teardown } from './helpers.js';
import { pool } from '../src/lib/db.js';
import { updateLocation } from '../src/modules/riders/locationStore.js';
import { acceptOffer, createOfferForOrder, endOffer } from '../src/modules/dispatch/service.js';
import { startDispatch } from '../src/modules/dispatch/queue.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await setupApp();
});
afterAll(() => teardown(app));

type Actor = { id: string; token: string };
type World = { riders: Actor[]; restaurant: Actor; customer: Actor; pickup: { lat: number; lng: number } };

// Each test gets its own "city" far from the others, so riders from one test never show up in another.
let cityIdx = 0;
async function makeWorld(riders: number, capacity = 2): Promise<World> {
  const center = { lat: 10 + cityIdx * 1.5, lng: 70 + cityIdx * 1.5 };
  cityIdx++;
  const res = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { riders, restaurants: 1, customers: 1, near: center, rider_capacity: capacity },
  });
  const a = res.json();
  const r = await pool.query('SELECT lat, lng FROM restaurants WHERE user_id = $1', [a.restaurants[0].id]);
  const pickup = { lat: r.rows[0].lat, lng: r.rows[0].lng };
  // Line riders up north of the restaurant, 300 m apart (all inside the 5 km radius), so rider 0 is nearest.
  await Promise.all(
    a.riders.map((rd: Actor, i: number) => updateLocation(rd.id, { lat: pickup.lat + (0.1 + i * 0.3) / 111, lng: pickup.lng })),
  );
  return { riders: a.riders, restaurant: a.restaurants[0], customer: a.customers[0], pickup };
}

let keyN = 0;
async function readyOrder(w: World) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...auth(w.customer.token), 'idempotency-key': `d-${keyN++}` },
    payload: { restaurant_id: w.restaurant.id, items: [{ name: 'Idli', price: 50, qty: 1 }] },
  });
  const id = res.json().id as string;
  // Fast-forward past payment and cooking for these tests.
  await pool.query("UPDATE orders SET status = 'READY', payment_status = 'PAID' WHERE id = $1", [id]);
  return id;
}

const offersOf = (w: World, i: number) =>
  app.inject({ method: 'GET', url: `/api/riders/${w.riders[i].id}/offers`, headers: auth(w.riders[i].token) });
const accept = (w: World, i: number, offerId: string) =>
  app.inject({ method: 'POST', url: `/api/riders/${w.riders[i].id}/offers/${offerId}/accept`, headers: auth(w.riders[i].token) });
const riderRow = async (id: string) =>
  (await pool.query('SELECT capacity, active_load, reserved FROM riders WHERE user_id = $1', [id])).rows[0];

describe('dispatch: offers and acceptance', () => {
  it('offers a READY order to the nearest available rider', async () => {
    const w = await makeWorld(3);
    const orderId = await readyOrder(w);
    const r = await createOfferForOrder(orderId);
    expect(r.status).toBe('offered');
    const list = (await offersOf(w, 0)).json();
    expect(list.offers).toHaveLength(1);
    expect(list.offers[0]).toMatchObject({ order_id: orderId });
    expect(list.offers[0].offer_id).toBeTruthy();
    expect((await riderRow(w.riders[0].id)).reserved).toBe(1); // a slot is held while the offer is live
  });

  it('assigns the order on accept and turns the reservation into load', async () => {
    const w = await makeWorld(2);
    const orderId = await readyOrder(w);
    const r = await createOfferForOrder(orderId);
    if (r.status !== 'offered') throw new Error('expected offer');
    const res = await accept(w, 0, r.offer.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().order.rider_id).toBe(w.riders[0].id);
    expect(await riderRow(w.riders[0].id)).toMatchObject({ active_load: 1, reserved: 0 });
    expect((await offersOf(w, 0)).json().offers).toHaveLength(0);
  });

  it("does not let a rider accept another rider's offer", async () => {
    const w = await makeWorld(2);
    const orderId = await readyOrder(w);
    const r = await createOfferForOrder(orderId);
    if (r.status !== 'offered') throw new Error('expected offer');
    const res = await accept(w, 1, r.offer.id);
    expect(res.statusCode).toBe(404);
  });

  it('rejects a late accept with 409 and moves the order to the next rider', async () => {
    const w = await makeWorld(2);
    const orderId = await readyOrder(w);
    const r = await createOfferForOrder(orderId);
    if (r.status !== 'offered') throw new Error('expected offer');
    // Simulate the 30 s passing.
    await pool.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1", [r.offer.id]);
    const late = await accept(w, 0, r.offer.id);
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('OFFER_EXPIRED');
    expect((await riderRow(w.riders[0].id)).reserved).toBe(0); // slot given back
    const next = await createOfferForOrder(orderId);
    expect(next.status === 'offered' && next.offer.rider_id).toBe(w.riders[1].id);
  });

  it('moves a rejected offer to the next rider', async () => {
    const w = await makeWorld(2);
    const orderId = await readyOrder(w);
    const r = await createOfferForOrder(orderId);
    if (r.status !== 'offered') throw new Error('expected offer');
    const rej = await app.inject({
      method: 'POST',
      url: `/api/riders/${w.riders[0].id}/offers/${r.offer.id}/reject`,
      headers: auth(w.riders[0].token),
    });
    expect(rej.json().rejected).toBe(true);
    const next = await createOfferForOrder(orderId);
    expect(next.status === 'offered' && next.offer.rider_id).toBe(w.riders[1].id);
  });

  it('never offers a rider more orders than their capacity', async () => {
    const w = await makeWorld(1, 2); // one rider who can carry 2
    const ids = [await readyOrder(w), await readyOrder(w), await readyOrder(w)];
    const results = [];
    for (const id of ids) results.push(await createOfferForOrder(id));
    expect(results.map((r) => r.status)).toEqual(['offered', 'offered', 'no_rider']);
    expect(await riderRow(w.riders[0].id)).toMatchObject({ active_load: 0, reserved: 2 });
  });

  it('withdraws the live offer and frees the slot when an order is cancelled', async () => {
    const w = await makeWorld(1);
    const orderId = await readyOrder(w);
    await createOfferForOrder(orderId);
    const admin = app.jwt.sign({ sub: w.customer.id, role: 'admin' });
    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: auth(admin),
      payload: { status: 'CANCELLED', reason: 'test' },
    });
    expect((await riderRow(w.riders[0].id)).reserved).toBe(0);
    expect((await offersOf(w, 0)).json().offers).toHaveLength(0);
  });
});

describe('dispatch: concurrency (no double assignment, no over-capacity)', () => {
  it('creates exactly one live offer when 10 workers dispatch the same order at once', async () => {
    const w = await makeWorld(5);
    const orderId = await readyOrder(w);
    const results = await Promise.all(Array.from({ length: 10 }, () => createOfferForOrder(orderId)));
    expect(results.filter((r) => r.status === 'offered')).toHaveLength(1);
    const n = await pool.query("SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
    expect(n.rows[0].n).toBe(1);
  });

  it('accept racing reject on one offer: exactly one wins, 20 times in a row', async () => {
    const w = await makeWorld(1, 5);
    for (let i = 0; i < 20; i++) {
      const orderId = await readyOrder(w);
      const r = await createOfferForOrder(orderId);
      if (r.status !== 'offered') throw new Error('expected offer');
      const [a, b] = await Promise.allSettled([
        acceptOffer(w.riders[0].id, r.offer.id),
        endOffer(r.offer.id, 'rejected', w.riders[0].id),
      ]);
      const order = (await pool.query('SELECT rider_id FROM orders WHERE id = $1', [orderId])).rows[0];
      const offer = (await pool.query('SELECT status FROM offers WHERE id = $1', [r.offer.id])).rows[0];
      if (order.rider_id) expect(offer.status).toBe('ACCEPTED');
      else expect(offer.status).toBe('REJECTED');
      expect(a.status === 'fulfilled' || b.status === 'fulfilled').toBe(true);
      // Tidy up so the rider has room for the next round.
      if (order.rider_id) await pool.query("UPDATE orders SET status = 'DELIVERED' WHERE id = $1", [orderId]);
      await pool.query('UPDATE riders SET active_load = 0, reserved = 0 WHERE user_id = $1', [w.riders[0].id]);
    }
  });

  it('40 orders, 10 riders of capacity 2, everything in parallel: zero double assignment', async () => {
    const w = await makeWorld(10, 2);
    const orderIds = await Promise.all(Array.from({ length: 40 }, () => readyOrder(w)));

    for (let round = 0; round < 4; round++) {
      // Every order is dispatched at the same time ...
      await Promise.all(orderIds.map((id) => createOfferForOrder(id)));
      // ... and every rider accepts all their live offers at the same time, twice (duplicate taps).
      const pending = await pool.query(
        "SELECT id, rider_id FROM offers WHERE status = 'PENDING' AND order_id = ANY($1::uuid[])",
        [orderIds],
      );
      await Promise.allSettled(
        pending.rows.flatMap((p) => [acceptOffer(p.rider_id, p.id), acceptOffer(p.rider_id, p.id)]),
      );
    }

    // Invariant 1: no order has more than one accepted offer, and rider_id matches it.
    const doubles = await pool.query(
      `SELECT order_id FROM offers WHERE status = 'ACCEPTED' AND order_id = ANY($1::uuid[])
       GROUP BY order_id HAVING count(*) > 1`,
      [orderIds],
    );
    expect(doubles.rowCount).toBe(0);
    const mismatch = await pool.query(
      `SELECT o.id FROM orders o LEFT JOIN offers f ON f.order_id = o.id AND f.status = 'ACCEPTED'
       WHERE o.id = ANY($1::uuid[]) AND o.rider_id IS DISTINCT FROM f.rider_id`,
      [orderIds],
    );
    expect(mismatch.rowCount).toBe(0);

    // Invariant 2: no rider over capacity, and load equals the orders they really hold.
    const riders = await pool.query(
      `SELECT r.user_id, r.capacity, r.active_load, r.reserved,
              (SELECT count(*)::int FROM orders o WHERE o.rider_id = r.user_id) AS held
       FROM riders r WHERE r.user_id = ANY($1::uuid[])`,
      [w.riders.map((r) => r.id)],
    );
    for (const r of riders.rows) {
      expect(r.active_load + r.reserved).toBeLessThanOrEqual(r.capacity);
      expect(r.active_load).toBe(r.held);
    }

    // With 10 riders x capacity 2, exactly 20 orders can be assigned; the other 20 wait.
    const assigned = await pool.query('SELECT count(*)::int AS n FROM orders WHERE id = ANY($1::uuid[]) AND rider_id IS NOT NULL', [orderIds]);
    expect(assigned.rows[0].n).toBe(20);
  });
});

describe('dispatch: through the real queue worker', () => {
  it('marking an order READY produces an offer in the background, never in the request', async () => {
    const stop = startDispatch();
    try {
      const w = await makeWorld(2);
      const res = await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { ...auth(w.customer.token), 'idempotency-key': 'worker-1' },
        payload: { restaurant_id: w.restaurant.id, items: [{ name: 'Vada', price: 40, qty: 1 }] },
      });
      const orderId = res.json().id;
      await pool.query("UPDATE orders SET status = 'ACCEPTED', payment_status = 'PAID' WHERE id = $1", [orderId]);
      const ready = await app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/status`,
        headers: auth(w.restaurant.token),
        payload: { status: 'READY' },
      });
      expect(ready.json().rider_id).toBeNull(); // the request itself did not assign anyone

      let offers: { order_id: string }[] = [];
      for (let i = 0; i < 50 && !offers.length; i++) {
        await new Promise((r) => setTimeout(r, 100));
        offers = (await offersOf(w, 0)).json().offers;
      }
      expect(offers[0]?.order_id).toBe(orderId);
    } finally {
      await stop();
    }
  });
});
