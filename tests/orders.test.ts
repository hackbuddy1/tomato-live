import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { auth, createActors, setupApp, teardown } from './helpers.js';
import { pool } from '../src/lib/db.js';

let app: FastifyInstance;
let actors: Awaited<ReturnType<typeof createActors>>;

beforeAll(async () => {
  app = await setupApp();
  actors = await createActors(app);
});
afterAll(() => teardown(app));

const body = () => ({ restaurant_id: actors.restaurants[0].id, items: [{ name: 'Dosa', price: 120, qty: 2 }] });

describe('POST /api/orders', () => {
  it('creates an order with a server-computed total', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...auth(actors.customers[0].token), 'idempotency-key': 'a-1' },
      payload: body(),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: 'PLACED', total: 240 });
  });

  it('creates exactly one order when 20 identical requests race', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: { ...auth(actors.customers[0].token), 'idempotency-key': 'race-1' },
          payload: body(),
        }),
      ),
    );
    const ids = new Set(results.map((r) => r.json().id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    const count = await pool.query("SELECT count(*)::int AS n FROM orders WHERE idempotency_key = 'race-1'");
    expect(count.rows[0].n).toBe(1);
  });

  it('rejects reuse of a key with a different body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...auth(actors.customers[0].token), 'idempotency-key': 'a-1' },
      payload: { restaurant_id: actors.restaurants[0].id, total: 1 },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('requires the Idempotency-Key header and a customer token', async () => {
    const noKey = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: auth(actors.customers[0].token),
      payload: body(),
    });
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json().error.code).toBe('VALIDATION_ERROR');
    const asRider = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...auth(actors.riders[0].token), 'idempotency-key': 'x' },
      payload: body(),
    });
    expect(asRider.statusCode).toBe(403);
  });
});

describe('demo test logins', () => {
  it('lets reviewers log in with the documented demo accounts', async () => {
    const { seedDemoUsers, DEMO_PASSWORD } = await import('../src/modules/auth/routes.js');
    await seedDemoUsers();
    await seedDemoUsers(); // safe to run on every boot
    for (const role of ['customer', 'restaurant', 'rider', 'admin']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: `demo-${role}@tomato.dev`, password: DEMO_PASSWORD },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().user.role).toBe(role);
    }
  });
});

describe('POST /api/orders/:id/status', () => {
  it('rejects illegal transitions with 409', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...auth(actors.customers[0].token), 'idempotency-key': 'sm-1' },
      payload: body(),
    });
    const id = created.json().id;
    const res = await app.inject({
      method: 'POST',
      url: `/api/orders/${id}/status`,
      headers: auth(actors.restaurants[0].token),
      payload: { status: 'DELIVERED' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('INVALID_TRANSITION');
  });
});
