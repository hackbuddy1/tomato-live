import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { auth, setupApp, teardown } from './helpers.js';
import { pool } from '../src/lib/db.js';
import { updateLocation } from '../src/modules/riders/locationStore.js';
import { acceptOffer, createOfferForOrder } from '../src/modules/dispatch/service.js';
import { startTracking } from '../src/modules/tracking/hub.js';

let app: FastifyInstance;
let base: string;
let stopTracking: () => Promise<void>;
let actors: any;

beforeAll(async () => {
  app = await setupApp();
  await app.listen({ port: 0, host: '127.0.0.1' }); // real server: SSE needs a real socket
  const addr = app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
  stopTracking = startTracking();
  const res = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { riders: 1, restaurants: 1, customers: 2, near: { lat: 30, lng: 75 }, rider_capacity: 2 },
  });
  actors = res.json();
});
afterAll(async () => {
  await stopTracking();
  await teardown(app);
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.GEMINI_API_KEY;
});

let n = 0;
async function assignedOrder() {
  const res = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...auth(actors.customers[0].token), 'idempotency-key': `t-${n++}` },
    payload: { restaurant_id: actors.restaurants[0].id, items: [{ name: 'Thali', price: 200, qty: 1 }] },
  });
  const id = res.json().id;
  await pool.query("UPDATE orders SET status = 'READY', payment_status = 'PAID' WHERE id = $1", [id]);
  const o = (await pool.query('SELECT pickup_lat, pickup_lng FROM orders WHERE id = $1', [id])).rows[0];
  // Give the single test rider free capacity again for each new order.
  await pool.query('UPDATE riders SET active_load = 0, reserved = 0 WHERE user_id = $1', [actors.riders[0].id]);
  await updateLocation(actors.riders[0].id, { lat: o.pickup_lat + 0.01, lng: o.pickup_lng });
  const offer = await createOfferForOrder(id);
  if (offer.status !== 'offered') throw new Error('no offer');
  await acceptOffer(actors.riders[0].id, offer.offer.id);
  return { id, pickup: { lat: o.pickup_lat, lng: o.pickup_lng } };
}

// Reads SSE events from a fetch stream until `count` events of interest arrive.
async function readEvents(url: string, until: (events: { event: string; data: any }[]) => boolean, action?: () => Promise<void>) {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal });
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const events: { event: string; data: any }[] = [];
  let buf = '';
  let acted = false;
  const deadline = Date.now() + 8000;
  while (!until(events) && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = block.match(/^event: (.+)$/m)?.[1];
      const data = block.match(/^data: (.+)$/m)?.[1];
      if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
    }
    if (!acted && events.some((e) => e.event === 'snapshot') && action) {
      acted = true;
      await action();
    }
  }
  ctrl.abort();
  return events;
}

describe('live tracking (SSE)', () => {
  it('rejects a stream without a valid token', async () => {
    const { id } = await assignedOrder();
    const res = await fetch(`${base}/api/orders/${id}/track`);
    expect(res.status).toBe(401);
    const other = await fetch(`${base}/api/orders/${id}/track?token=${actors.customers[1].token}`);
    expect(other.status).toBe(403); // someone else's order
  });

  it('sends a snapshot, then live rider locations with a fresh ETA, then status changes', async () => {
    const { id, pickup } = await assignedOrder();
    const riderToken = actors.riders[0].token;
    const events = await readEvents(
      `${base}/api/orders/${id}/track?token=${actors.customers[0].token}`,
      (evs) => evs.some((e) => e.event === 'status' && e.data.status === 'PICKED_UP') && evs.filter((e) => e.event === 'location').length >= 2,
      async () => {
        // Rider moves closer, then picks up, then moves toward the customer.
        await updateLocation(actors.riders[0].id, { lat: pickup.lat + 0.005, lng: pickup.lng, speed: 6 });
        await app.inject({ method: 'POST', url: `/api/orders/${id}/status`, headers: auth(riderToken), payload: { status: 'PICKED_UP' } });
        await updateLocation(actors.riders[0].id, { lat: pickup.lat + 0.008, lng: pickup.lng + 0.008, speed: 6 });
      },
    );
    const snap = events.find((e) => e.event === 'snapshot')!;
    expect(snap.data).toMatchObject({ order_id: id, status: 'READY' });
    expect(snap.data.eta.eta_minutes).toBeGreaterThan(0);
    const locs = events.filter((e) => e.event === 'location');
    expect(locs[0].data.rider.lat).toBeCloseTo(pickup.lat + 0.005, 5);
    expect(locs[0].data.eta.eta_minutes).toBeGreaterThan(0);
    expect(events.some((e) => e.event === 'status' && e.data.status === 'PICKED_UP')).toBe(true);
  });
});

describe('Gemini model ranking', () => {
  it('prefers stable, fast, newest Flash models and skips special-purpose ones', async () => {
    const { rankModels } = await import('../src/modules/support/gemini.js');
    const ranked = rankModels([
      'gemini-2.5-flash', 'gemini-3.8-flash', 'gemini-3.8-flash-lite', 'gemini-3.9-flash-preview',
      'gemini-3.8-flash-image', 'gemini-3.1-pro', 'gemini-3.8-flash-tts',
    ]);
    expect(ranked).toEqual(['gemini-3.8-flash-lite', 'gemini-3.8-flash', 'gemini-2.5-flash', 'gemini-3.9-flash-preview']);
  });
});

describe('AI support', () => {
  const ask = (question: string, orderId?: string, token = actors.customers[0].token) =>
    app.inject({ method: 'POST', url: '/api/support/ask', headers: auth(token), payload: { question, ...(orderId ? { order_id: orderId } : {}) } });

  it('answers "where is my order?" from real data when no model key is set', async () => {
    const { id } = await assignedOrder();
    const res = await ask('Where is my order?', id);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('READY');
    expect(body.answer).toContain('Status: READY');
    expect(body.answer).toMatch(/about \d+ minutes/);
    expect(body.source).toBe('template');
  });

  it("refuses to answer about someone else's order", async () => {
    const { id } = await assignedOrder();
    const res = await ask('Where is my order?', id, actors.customers[1].token);
    expect(res.statusCode).toBe(403);
  });

  it('explains a delay with the classified reason', async () => {
    const { id } = await assignedOrder();
    // Pretend the order was placed an hour ago and the kitchen took 55 minutes.
    await pool.query("UPDATE orders SET created_at = now() - interval '60 minutes' WHERE id = $1", [id]);
    await pool.query(
      `INSERT INTO order_events (order_id, type, created_at) VALUES
       ($1, 'STATUS_ACCEPTED', now() - interval '58 minutes'), ($1, 'STATUS_READY', now() - interval '3 minutes')`,
      [id],
    );
    const res = await ask('Why is my order late?', id);
    expect(res.json().delay.reason_code).toBe('KITCHEN_DELAY');
    expect(res.json().answer).toContain('restaurant is taking longer');
  });

  it('uses the model answer when it is grounded, via real tool calls', async () => {
    const { id } = await assignedOrder();
    process.env.GEMINI_API_KEY = 'test-key';
    const realFetch = globalThis.fetch;
    let round = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (!String(url).includes('generativelanguage')) return realFetch(url, init);
      if (!String(url).includes(':generateContent')) return new Response('{}', { status: 404 }); // ListModels
      round++;
      const reply =
        round === 1
          ? { parts: [{ functionCall: { id: 'c1', name: 'get_order_status', args: { order_id: id } } }] }
          : { parts: [{ text: 'Your food is ready and a partner is on the way to collect it. Status: READY.' }] };
      return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', ...reply } }] }), { status: 200 });
    });
    const body = (await ask('Where is my order?', id)).json();
    expect(body.source).toBe('gemini');
    expect(body.tools_used).toContain('get_order_status');
  });

  it('moves to the next model when one times out or is overloaded', async () => {
    const { id } = await assignedOrder();
    process.env.GEMINI_API_KEY = 'test-key';
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const u = String(url);
      if (!u.includes('generativelanguage')) return realFetch(url, init);
      if (!u.includes(':generateContent')) return new Response('{}', { status: 404 }); // ListModels
      const model = u.match(/models\/([^:]+):/)![1];
      seen.push(model);
      if (seen.length === 1) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      if (seen.length === 2) return new Response('{}', { status: 503 });
      return new Response(
        JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'A partner is collecting your food. Status: READY.' }] } }] }),
        { status: 200 },
      );
    });
    const body = (await ask('Where is my order?', id)).json();
    expect(new Set(seen).size).toBe(3); // three different models tried
    expect(body.source).toBe('gemini');
    expect(body.model).toBe(seen[2]);
  });

  it('discards a model answer that invents a status', async () => {
    const { id } = await assignedOrder();
    process.env.GEMINI_API_KEY = 'test-key';
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (!String(url).includes('generativelanguage')) return realFetch(url, init);
      if (!String(url).includes(':generateContent')) return new Response('{}', { status: 404 }); // ListModels
      return new Response(
        JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Good news, it was delivered! Status: DELIVERED.' }] } }] }),
        { status: 200 },
      );
    });
    const body = (await ask('Where is my order?', id)).json();
    expect(body.source).toBe('template');
    expect(body.answer).not.toContain('DELIVERED');
    expect(body.answer).toContain('Status: READY');
  });

  it('gives ops a delay report with counts per reason', async () => {
    const admin = app.jwt.sign({ sub: actors.customers[0].id, role: 'admin' });
    const res = await app.inject({ method: 'GET', url: '/api/ops/delays', headers: auth(admin) });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().summary).length).toBeGreaterThan(0);
    expect(res.json().orders[0]).toHaveProperty('reason_code');
  });
});
