// Load simulator: N moving riders and M orders against a running deployment.
//
//   npx tsx scripts/simulate.ts https://tomato-live.onrender.com --riders=100 --orders=300 --duration=120
// (Call it through npx, not "npm run": PowerShell drops the "--" that npm needs to pass flags on.)
//
// Every rider is an independent loop, like a real phone: it pings its location every 5 s,
// polls for offers every 2 s, accepts most of them (ignores ~10% to exercise the 30 s timeout),
// rides to the restaurant, marks PICKED_UP, rides to the customer, marks DELIVERED.
// Orders are placed at a steady rate, paid through the signed webhook, and marked READY by the
// restaurant after a short prep time. At the end the server's own integrity report is checked.
import { randomUUID } from 'node:crypto';
import { computeSignature } from '../src/modules/payments/signature.js';

// ---------- arguments ----------
const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const flags = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((a) => a.startsWith('--'))
    .map((a) => a.slice(2).split('=') as [string, string]),
);
const num = (k: string, d: number) => (flags[k] !== undefined ? Number(flags[k]) : d);
const BASE = (positional[0] ?? 'http://localhost:3000').replace(/\/$/, '');
const RIDERS = num('riders', 100);
const ORDERS = num('orders', 200);
const DURATION_S = num('duration', 120); // seconds over which orders are placed
const IGNORE = num('ignore', 0.1); // share of offers a rider ignores
const CAPACITY = num('capacity', 2);
const STEP_KM = num('step', 0.6); // distance covered per 5 s ping (fast-forward so trips take seconds)
const POLL_MS = num('poll', 2000);
const DRAIN_S = num('drain', 180); // extra time after the last order to finish deliveries
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (p: { lat: number; lng: number }, km: number) => {
  const r = km * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  return { lat: p.lat + (r * Math.cos(t)) / 111.32, lng: p.lng + (r * Math.sin(t)) / (111.32 * Math.cos((p.lat * Math.PI) / 180)) };
};
const distKm = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const dLat = (b.lat - a.lat) * 111.32;
  const dLng = (b.lng - a.lng) * 111.32 * Math.cos((a.lat * Math.PI) / 180);
  return Math.sqrt(dLat * dLat + dLng * dLng);
};

// ---------- HTTP with per-endpoint stats ----------
type Stat = { n: number; errors: number; byStatus: Record<string, number>; ms: number[] };
const stats = new Map<string, Stat>();
let totalRequests = 0;

async function http(label: string, method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {}) {
  const st = stats.get(label) ?? { n: 0, errors: 0, byStatus: {}, ms: [] };
  stats.set(label, st);
  const t0 = performance.now();
  let status = 0;
  let json: any = null;
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: {
        ...(opts.body !== undefined || opts.raw ? { 'content-type': 'application/json' } : {}),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...opts.headers,
      },
      body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
      signal: AbortSignal.timeout(30_000),
    });
    status = res.status;
    const text = await res.text();
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON, e.g. a proxy error page */
    }
  } catch {
    status = 0; // network error or timeout
  }
  totalRequests++;
  st.n++;
  st.ms.push(performance.now() - t0);
  st.byStatus[status] = (st.byStatus[status] ?? 0) + 1;
  if (status === 0 || status >= 500) st.errors++;
  return { status, json };
}

// ---------- world state ----------
type Job = { orderId: string; pickup: { lat: number; lng: number }; drop: { lat: number; lng: number }; picked: boolean };
type Rider = { id: string; token: string; pos: { lat: number; lng: number }; jobs: Map<string, Job>; seen: Set<string>; maxJobs: number };
type OrderTrack = { created: number; ready?: number; assigned?: number; delivered?: number; accepts: number };
const orders = new Map<string, OrderTrack>();
let acceptConflicts = 0;
let lateAccepts = 0;
let capacityViolations = 0;
let running = true;
let firstServerTime: string | null = null; // earliest order created_at, from the server's own clock

function pct(xs: number[], p: number) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

async function riderMoveLoop(r: Rider) {
  await sleep(Math.random() * 5000); // spread pings over the 5 s window
  while (running) {
    // Head to the nearest pending pickup first, then the nearest drop (natural batching).
    const jobs = [...r.jobs.values()];
    const pickups = jobs.filter((j) => !j.picked);
    const targetJob = (pickups.length ? pickups : jobs).sort(
      (a, b) => distKm(r.pos, a.picked ? a.drop : a.pickup) - distKm(r.pos, b.picked ? b.drop : b.pickup),
    )[0];
    if (targetJob) {
      const target = targetJob.picked ? targetJob.drop : targetJob.pickup;
      const d = distKm(r.pos, target);
      if (d <= STEP_KM) {
        r.pos = { ...target };
        const status = targetJob.picked ? 'DELIVERED' : 'PICKED_UP';
        const res = await http(`POST status ${status}`, 'POST', `/api/orders/${targetJob.orderId}/status`, { token: r.token, body: { status } });
        if (res.status === 200) {
          if (status === 'PICKED_UP') targetJob.picked = true;
          else {
            r.jobs.delete(targetJob.orderId);
            const o = orders.get(targetJob.orderId);
            if (o) o.delivered = Date.now();
          }
        }
      } else {
        const f = STEP_KM / d;
        r.pos = { lat: r.pos.lat + (target.lat - r.pos.lat) * f, lng: r.pos.lng + (target.lng - r.pos.lng) * f };
      }
    } else {
      r.pos = jitter(r.pos, 0.05); // idle riders drift a little
    }
    await http('POST location', 'POST', `/api/riders/${r.id}/location`, { token: r.token, body: { ...r.pos, speed: 8 } });
    await sleep(5000);
  }
}

async function riderOfferLoop(r: Rider) {
  await sleep(Math.random() * POLL_MS);
  while (running) {
    const res = await http('GET offers', 'GET', `/api/riders/${r.id}/offers`, { token: r.token });
    for (const off of res.json?.offers ?? []) {
      if (r.seen.has(off.offer_id)) continue;
      r.seen.add(off.offer_id);
      if (Math.random() < IGNORE) continue; // let it time out on purpose
      const acc = await http('POST accept', 'POST', `/api/riders/${r.id}/offers/${off.offer_id}/accept`, { token: r.token });
      if (acc.status === 200) {
        const o = orders.get(off.order_id);
        if (o) {
          o.accepts++;
          o.assigned ??= Date.now();
        }
        r.jobs.set(off.order_id, { orderId: off.order_id, pickup: off.pickup, drop: off.dropoff, picked: false });
        r.maxJobs = Math.max(r.maxJobs, r.jobs.size);
        if (r.jobs.size > CAPACITY) capacityViolations++;
      } else if (acc.status === 409) {
        if (acc.json?.error?.code === 'OFFER_EXPIRED') lateAccepts++;
        else acceptConflicts++;
      }
    }
    await sleep(POLL_MS);
  }
}

async function placeOrder(customer: any, restaurant: any) {
  const drop = jitter(restaurant.location, 3);
  const res = await http('POST orders', 'POST', '/api/orders', {
    token: customer.token,
    headers: { 'idempotency-key': randomUUID() },
    body: { restaurant_id: restaurant.id, items: [{ name: 'Biryani', price: 250, qty: 1 }], dropoff: drop },
  });
  if (res.status !== 201) return;
  const orderId = res.json.id as string;
  orders.set(orderId, { created: Date.now(), accepts: 0 });
  if (!firstServerTime || res.json.created_at < firstServerTime) firstServerTime = res.json.created_at;

  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: res.json.total } });
  const t = Math.floor(Date.now() / 1000);
  await http('POST webhook', 'POST', '/api/payments/webhook', {
    raw,
    headers: { 'x-signature': `t=${t},v1=${computeSignature(SECRET, t, raw)}` },
  });

  await sleep(3000 + Math.random() * 7000); // kitchen prep
  const ready = await http('POST status READY', 'POST', `/api/orders/${orderId}/status`, { token: restaurant.token, body: { status: 'READY' } });
  if (ready.status === 200) orders.get(orderId)!.ready = Date.now();
}

async function main() {
  console.log(`Simulating against ${BASE}: ${RIDERS} riders (capacity ${CAPACITY}), ${ORDERS} orders over ${DURATION_S} s\n`);

  // Wake the app if it is asleep.
  for (let i = 0; i < 8; i++) {
    const h = await http('health', 'GET', '/health');
    if (h.status === 200) break;
    console.log('  waiting for the app to wake up...');
    await sleep(10_000);
  }

  const startedAt = new Date();
  const center = { lat: 12.9 + Math.random() * 0.2, lng: 77.5 + Math.random() * 0.2 };
  const actors = await http('POST eval/actors', 'POST', '/api/eval/actors', {
    body: { riders: RIDERS, restaurants: Math.max(5, Math.round(RIDERS / 10)), customers: Math.max(10, Math.round(RIDERS / 2)), near: center, rider_capacity: CAPACITY },
  });
  if (actors.status !== 201) {
    console.error('Could not create actors:', actors.status, actors.json);
    process.exit(1);
  }
  const riders: Rider[] = actors.json.riders.map((r: any) => ({ id: r.id, token: r.token, pos: r.location, jobs: new Map(), seen: new Set(), maxJobs: 0 }));
  const restaurants = actors.json.restaurants;
  const customers = actors.json.customers;
  console.log(`  created ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`);

  const loops = riders.flatMap((r) => [riderMoveLoop(r), riderOfferLoop(r)]);

  // Place orders at a steady rate.
  const gap = (DURATION_S * 1000) / ORDERS;
  const placing: Promise<void>[] = [];
  const t0 = Date.now();
  const progress = setInterval(() => {
    const all = [...orders.values()];
    console.log(
      `  t=${Math.round((Date.now() - t0) / 1000)}s  placed ${all.length}  assigned ${all.filter((o) => o.assigned).length}  delivered ${all.filter((o) => o.delivered).length}  requests ${totalRequests}`,
    );
  }, 10_000);
  for (let i = 0; i < ORDERS; i++) {
    placing.push(placeOrder(customers[i % customers.length], restaurants[i % restaurants.length]).catch(() => {}));
    await sleep(gap);
  }
  await Promise.all(placing);
  const placedAt = Date.now();

  // Let deliveries finish.
  while (Date.now() - placedAt < DRAIN_S * 1000) {
    const all = [...orders.values()];
    if (all.length && all.every((o) => o.delivered)) break;
    await sleep(2000);
  }
  running = false;
  clearInterval(progress);
  await Promise.race([Promise.all(loops), sleep(8000)]);
  const elapsed = (Date.now() - t0) / 1000;

  // ---------- report ----------
  const all = [...orders.values()];
  const assignMs = all.filter((o) => o.ready && o.assigned).map((o) => o.assigned! - o.ready!);
  const doubleClient = all.filter((o) => o.accepts > 1).length;
  console.log('\n================ RESULTS ================');
  console.log(`Orders placed      ${all.length} / ${ORDERS}`);
  console.log(`Marked READY       ${all.filter((o) => o.ready).length}`);
  console.log(`Assigned           ${all.filter((o) => o.assigned).length}`);
  console.log(`Delivered          ${all.filter((o) => o.delivered).length}`);
  console.log(`READY -> assigned  p50 ${(pct(assignMs, 50) / 1000).toFixed(1)} s, p95 ${(pct(assignMs, 95) / 1000).toFixed(1)} s, max ${(Math.max(0, ...assignMs) / 1000).toFixed(1)} s`);
  console.log(`Late accepts (409) ${lateAccepts}   other accept conflicts ${acceptConflicts}`);
  console.log(`Requests           ${totalRequests} in ${elapsed.toFixed(0)} s (${(totalRequests / elapsed).toFixed(1)} req/s)\n`);

  console.log('Endpoint                    count  5xx/net   p50 ms   p95 ms   statuses');
  for (const [label, st] of [...stats.entries()].sort((a, b) => b[1].n - a[1].n)) {
    console.log(
      `${label.padEnd(27)} ${String(st.n).padStart(5)}  ${String(st.errors).padStart(7)}  ${pct(st.ms, 50).toFixed(0).padStart(7)}  ${pct(st.ms, 95).toFixed(0).padStart(7)}   ${JSON.stringify(st.byStatus)}`,
    );
  }

  // Count from the first order's server timestamp (minus 1 s), so a laptop clock that runs
  // fast or slow cannot make the report miss orders.
  const since = firstServerTime ? new Date(new Date(firstServerTime).getTime() - 1000).toISOString() : startedAt.toISOString();
  const integrity = await http('GET eval/integrity', 'GET', `/api/eval/integrity?since=${encodeURIComponent(since)}`);
  console.log('\nServer integrity report:', JSON.stringify(integrity.json));
  console.log(`Client-side checks: orders accepted by 2+ riders = ${doubleClient}, rider over capacity = ${capacityViolations}`);

  const serverErrors = [...stats.values()].reduce((s, x) => s + x.errors, 0);
  const pass = integrity.json?.ok === true && doubleClient === 0 && capacityViolations === 0;
  console.log(`\nZERO DOUBLE ASSIGNMENT / CAPACITY: ${pass ? 'PASS' : 'FAIL'}`);
  console.log(`Server errors (5xx or network): ${serverErrors}`);
  process.exit(pass ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
