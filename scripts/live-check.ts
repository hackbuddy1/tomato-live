// End-to-end check of a running deployment: order -> payment -> READY -> offer -> late accept
// rejected -> next rider accepts -> pickup -> delivery. Riders keep pinging every 5 s meanwhile.
// Usage: npm run live-check -- [baseUrl]      (default http://localhost:3000)
import { randomUUID } from 'node:crypto';
import { computeSignature } from '../src/modules/payments/signature.js';

const BASE = (process.argv[2] ?? 'http://localhost:3000').replace(/\/$/, '');
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: { name: string; ok: boolean; detail: string }[] = [];

function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...opts.headers,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON, e.g. a 502 page while the app wakes up */
  }
  return { status: res.status, json };
}

async function main() {
  console.log(`Checking ${BASE}\n`);

  // 1. Wake the app up (free instances sleep) and check health.
  let health = await call('GET', '/health').catch(() => ({ status: 0, json: null }));
  for (let i = 0; i < 6 && health.status !== 200; i++) {
    console.log('     app is waking up, waiting 15 s...');
    await sleep(15_000);
    health = await call('GET', '/health').catch(() => ({ status: 0, json: null }));
  }
  check('health', health.status === 200 && health.json?.redis === true, JSON.stringify(health.json));
  if (health.status !== 200) return;

  // 2. Fresh actors in a random spot so other test data never interferes.
  const near = { lat: 12.9 + Math.random() * 0.2, lng: 77.5 + Math.random() * 0.2 };
  const actors = await call('POST', '/api/eval/actors', {
    body: { riders: 3, restaurants: 1, customers: 1, near, rider_capacity: 2 },
  });
  check('create actors', actors.status === 201);
  const { riders, restaurants, customers } = actors.json;
  const restaurant = restaurants[0];
  const customer = customers[0];

  // Keep every rider online: ping their location every 5 s, like a real phone would.
  const ping = () =>
    Promise.all(
      riders.map((r: any) =>
        call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: r.location }).catch(() => null),
      ),
    );
  await ping();
  const pinger = setInterval(ping, 5000);

  try {
    // 3. Order.
    const order = await call('POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': randomUUID() },
      body: { restaurant_id: restaurant.id, items: [{ name: 'Masala Dosa', price: 120, qty: 2 }] },
    });
    check('create order', order.status === 201 && order.json.total === 240, `total ${order.json?.total}`);
    const orderId = order.json.id;

    // 4. Signed payment webhook.
    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: 240 } });
    const t = Math.floor(Date.now() / 1000);
    const payRes = await fetch(`${BASE}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${computeSignature(SECRET, t, raw)}` },
      body: raw,
    });
    const pay = await payRes.json();
    check('payment accepted the order', pay.order?.status === 'ACCEPTED', `status ${pay.order?.status}`);

    // 5. Restaurant marks READY. The request must NOT assign anyone itself.
    const ready = await call('POST', `/api/orders/${orderId}/status`, { token: restaurant.token, body: { status: 'READY' } });
    check('READY does not assign inside the request', ready.json?.status === 'READY' && ready.json?.rider_id === null);

    // 6. The worker should offer it to one rider within a few seconds.
    const findHolder = async () => {
      for (const [i, r] of riders.entries()) {
        const res = await call('GET', `/api/riders/${r.id}/offers`, { token: r.token });
        const offer = res.json?.offers?.find((o: any) => o.order_id === orderId);
        if (offer) return { i, rider: r, offer };
      }
      return null;
    };
    let first = null;
    const t0 = Date.now();
    while (!first && Date.now() - t0 < 15_000) {
      first = await findHolder();
      if (!first) await sleep(500);
    }
    check('worker sent an offer', Boolean(first), first ? `to rider ${first.i + 1} after ${((Date.now() - t0) / 1000).toFixed(1)} s, ${first.offer.distance_km?.toFixed(2)} km away` : 'none within 15 s');
    if (!first) return;

    // 7. Ignore it, wait out the 30 s, and check it moves to another rider.
    console.log('     waiting for the 30 s offer window to pass...');
    let second = null;
    const t1 = Date.now();
    while (Date.now() - t1 < 45_000) {
      await sleep(1000);
      const h = await findHolder();
      if (h && h.offer.offer_id !== first.offer.offer_id) {
        second = h;
        break;
      }
    }
    check('offer moved to the next rider after timeout', Boolean(second), second ? `rider ${second.i + 1}, ${((Date.now() - t1) / 1000).toFixed(0)} s later` : 'did not move within 45 s');

    // 8. The first rider tries to accept too late.
    const late = await call('POST', `/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/accept`, { token: first.rider.token });
    check('late accept is rejected', late.status === 409, `${late.status} ${late.json?.error?.code}`);
    if (!second) return;

    // 9. A different rider cannot steal the offer; the right rider accepts.
    const thief = riders.find((r: any) => r.id !== second!.rider.id);
    const steal = await call('POST', `/api/riders/${thief.id}/offers/${second.offer.offer_id}/accept`, { token: thief.token });
    check("another rider cannot accept someone else's offer", steal.status === 403 || steal.status === 404, String(steal.status));

    const acc = await call('POST', `/api/riders/${second.rider.id}/offers/${second.offer.offer_id}/accept`, { token: second.rider.token });
    check('rider accepts and is assigned', acc.status === 200 && acc.json?.order?.rider_id === second.rider.id);

    const again = await call('POST', `/api/riders/${second.rider.id}/offers/${second.offer.offer_id}/accept`, { token: second.rider.token });
    check('double tap on accept is harmless', again.status === 200 && again.json?.order?.rider_id === second.rider.id);

    // 10. Pickup and delivery by the assigned rider.
    const picked = await call('POST', `/api/orders/${orderId}/status`, { token: second.rider.token, body: { status: 'PICKED_UP' } });
    const delivered = await call('POST', `/api/orders/${orderId}/status`, { token: second.rider.token, body: { status: 'DELIVERED' } });
    check('pickup and delivery', picked.json?.status === 'PICKED_UP' && delivered.json?.status === 'DELIVERED');

    const riderAfter = await call('GET', `/api/riders/${second.rider.id}`, { token: second.rider.token });
    check('rider capacity freed after delivery', riderAfter.json?.active_load === 0, `active_load ${riderAfter.json?.active_load}`);

    const ev = await call('GET', `/api/orders/${orderId}/events`, { token: customer.token });
    console.log(`\n     order ${orderId}`);
    console.log(`     timeline: ${ev.json?.events?.map((e: any) => e.type).join(' -> ')}`);
  } finally {
    clearInterval(pinger);
  }
}

main()
  .catch((e) => check('script error', false, e.message))
  .finally(() => {
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} checks passed`);
    process.exit(failed ? 1 : 0);
  });
