import { redis } from './redis.js';

// Neon's free Postgres sleeps after 5 idle minutes and only counts compute while awake
// (100 CU-hours a month). Background loops must therefore not query Postgres when nothing
// is happening. Any real work (an order going READY, an offer, a rider ping) marks the
// system "active" for 10 minutes; the dispatch reconciler only touches Postgres while active.
const KEY = 'activity:dispatch';
const TTL_SEC = 600;

let lastMark = 0;
export async function markActive() {
  // Rider pings arrive every 5 s each; refreshing the flag once every 30 s is plenty.
  if (Date.now() - lastMark < 30_000) return;
  lastMark = Date.now();
  await redis.set(KEY, '1', 'EX', TTL_SEC);
}

export async function isActive() {
  return (await redis.exists(KEY)) === 1;
}

export function resetActivityThrottle() {
  lastMark = 0;
}
