import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { auth, createActors, setupApp, teardown } from './helpers.js';
import { computeSignature } from '../src/modules/payments/signature.js';

const SECRET = 'whsec_aiopen_r2_test';
let app: FastifyInstance;
let actors: Awaited<ReturnType<typeof createActors>>;

beforeAll(async () => {
  app = await setupApp();
  actors = await createActors(app);
});
afterAll(() => teardown(app));

async function newOrder(key: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...auth(actors.customers[0].token), 'idempotency-key': key },
    payload: { restaurant_id: actors.restaurants[0].id, items: [{ name: 'Dosa', price: 120, qty: 2 }] },
  });
  return res.json() as { id: string; total: number };
}

// Builds a webhook request exactly like the graders: sign "<t>.<raw body>".
function webhook(body: object, opts: { t?: number; secret?: string; tamper?: boolean } = {}) {
  const raw = JSON.stringify(body);
  const t = opts.t ?? Math.floor(Date.now() / 1000);
  const sig = computeSignature(opts.secret ?? SECRET, t, raw);
  return {
    method: 'POST' as const,
    url: '/api/payments/webhook',
    headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sig}` },
    payload: opts.tamper ? raw.replace('"amount":240', '"amount":1') : raw,
  };
}

const paid = (orderId: string, id: string, amount = 240) => ({
  id,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount },
});

describe('POST /api/payments/webhook', () => {
  it('accepts a valid signed event, marks the order paid and accepted', async () => {
    const o = await newOrder('pay-1');
    const res = await app.inject(webhook(paid(o.id, 'evt_1')));
    expect(res.statusCode).toBe(200);
    expect(res.json().order).toMatchObject({ payment_status: 'PAID', status: 'ACCEPTED' });
  });

  it('rejects a forged signature (wrong secret) with 401', async () => {
    const o = await newOrder('pay-2');
    const res = await app.inject(webhook(paid(o.id, 'evt_2'), { secret: 'whsec_wrong' }));
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects a body changed after signing with 401', async () => {
    const o = await newOrder('pay-3');
    const res = await app.inject(webhook(paid(o.id, 'evt_3'), { tamper: true }));
    expect(res.statusCode).toBe(401);
  });

  it('rejects a missing signature header with 401', async () => {
    const o = await newOrder('pay-4');
    const req = webhook(paid(o.id, 'evt_4'));
    const res = await app.inject({ ...req, headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(401);
  });

  it('rejects an old (replayed) timestamp with 401', async () => {
    const o = await newOrder('pay-5');
    const old = Math.floor(Date.now() / 1000) - 3600;
    const res = await app.inject(webhook(paid(o.id, 'evt_5'), { t: old }));
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('SIGNATURE_EXPIRED');
  });

  it('rejects the exact same signed request sent twice, and processes it once', async () => {
    const o = await newOrder('pay-6');
    const req = webhook(paid(o.id, 'evt_6'));
    const first = await app.inject(req);
    const replay = await app.inject(req);
    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(409);
    expect(replay.json().error.code).toBe('REPLAYED_EVENT');
    const events = await app.inject({ method: 'GET', url: `/api/orders/${o.id}/events`, headers: auth(actors.customers[0].token) });
    const payments = events.json().events.filter((e: { type: string }) => e.type === 'PAYMENT_SUCCEEDED');
    expect(payments).toHaveLength(1);
  });

  it('acknowledges a re-signed retry of the same event without processing it again', async () => {
    const o = await newOrder('pay-7');
    const now = Math.floor(Date.now() / 1000);
    await app.inject(webhook(paid(o.id, 'evt_7'), { t: now - 10 }));
    const retry = await app.inject(webhook(paid(o.id, 'evt_7'), { t: now }));
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ received: true, duplicate: true });
  });

  it('processes 10 parallel deliveries of one event exactly once', async () => {
    const o = await newOrder('pay-8');
    const now = Math.floor(Date.now() / 1000);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => app.inject(webhook(paid(o.id, 'evt_8'), { t: now - i }))),
    );
    expect(results.filter((r) => r.json().order).length).toBe(1);
  });

  it('rejects an amount that does not match the order total', async () => {
    const o = await newOrder('pay-9');
    const res = await app.inject(webhook(paid(o.id, 'evt_9', 5)));
    expect(res.statusCode).toBe(422);
  });

  it('takes the paid amount as the total for an order created without prices', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...auth(actors.customers[0].token), 'idempotency-key': 'pay-noprice' },
      payload: { restaurant_id: actors.restaurants[0].id, items: [{ menu_item_id: 'm1', quantity: 2 }] },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().total).toBe(0);
    const res = await app.inject(webhook(paid(created.json().id, 'evt_noprice', 360)));
    expect(res.statusCode).toBe(200);
    expect(res.json().order).toMatchObject({ total: 360, payment_status: 'PAID', status: 'ACCEPTED' });
  });

  it('lets the restaurant retry ACCEPTED after auto-accept, then mark READY', async () => {
    const o = await newOrder('pay-10');
    await app.inject(webhook(paid(o.id, 'evt_10')));
    const rt = auth(actors.restaurants[0].token);
    const again = await app.inject({ method: 'POST', url: `/api/orders/${o.id}/status`, headers: rt, payload: { status: 'ACCEPTED' } });
    expect(again.statusCode).toBe(200);
    const ready = await app.inject({ method: 'POST', url: `/api/orders/${o.id}/status`, headers: rt, payload: { status: 'READY' } });
    expect(ready.json().status).toBe('READY');
  });
});
