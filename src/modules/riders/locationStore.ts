import { redis } from '../../lib/redis.js';
import { bus } from '../../lib/bus.js';
import { config } from '../../config.js';
import { markActive } from '../../lib/activity.js';

// Rider live locations live only in Redis, never in Postgres:
//   riders:geo         GEO set (a sorted set with geohash scores) -> nearest-rider queries in O(log N + M)
//   riders:seen        sorted set, score = last ping time in ms   -> find silent riders cheaply
//   rider:loc:<id>     hash with the latest point (lat, lng, ts, heading, speed) for tracking
// A ping is 3 Redis writes sent in one round trip (MULTI pipeline), with no SQL at all, which
// is why 100 riders pinging every 5 s (20 writes/s) or 10,000 riders (2,000/s) is easy for Redis.
export const GEO_KEY = 'riders:geo';
export const SEEN_KEY = 'riders:seen';
const locKey = (id: string) => `rider:loc:${id}`;

export type RiderPoint = { lat: number; lng: number; heading?: number; speed?: number };

export async function updateLocation(riderId: string, p: RiderPoint, now = Date.now()) {
  const fields: Record<string, string | number> = { lat: p.lat, lng: p.lng, ts: now };
  if (p.heading !== undefined) fields.heading = p.heading;
  if (p.speed !== undefined) fields.speed = p.speed;
  await redis
    .multi()
    .geoadd(GEO_KEY, p.lng, p.lat, riderId) // note: GEO takes longitude first
    .zadd(SEEN_KEY, now, riderId)
    .hset(locKey(riderId), fields)
    .expire(locKey(riderId), 24 * 3600)
    .exec();
  bus.emit('rider.location', { riderId, ...p, ts: now });
  await markActive();
}

// Bulk version used by the test hook so freshly created riders are online at once.
export async function seedLocations(points: { id: string; lat: number; lng: number }[], now = Date.now()) {
  if (!points.length) return;
  const m = redis.multi();
  for (const p of points) {
    m.geoadd(GEO_KEY, p.lng, p.lat, p.id).zadd(SEEN_KEY, now, p.id).hset(locKey(p.id), { lat: p.lat, lng: p.lng, ts: now });
  }
  await m.exec();
}

// How many riders have pinged within the offline window. Dispatch uses this to stop retrying
// when nobody is online, so leftover orders do not poll the database forever.
export async function onlineRiderCount(now = Date.now()) {
  return redis.zcount(SEEN_KEY, now - config.riderOfflineSec * 1000, '+inf');
}

export async function getLocation(riderId: string) {
  const [h, seen] = await Promise.all([redis.hgetall(locKey(riderId)), redis.zscore(SEEN_KEY, riderId)]);
  if (!h.lat) return null;
  const ts = Number(h.ts);
  // Online only while the rider is still in riders:seen (the sweeper removes silent riders).
  return {
    lat: Number(h.lat),
    lng: Number(h.lng),
    heading: h.heading !== undefined ? Number(h.heading) : undefined,
    speed: h.speed !== undefined ? Number(h.speed) : undefined,
    updated_at: new Date(ts).toISOString(),
    online: seen !== null && Date.now() - Number(seen) < config.riderOfflineSec * 1000,
  };
}

export type NearbyRider = { id: string; distance_km: number; lat: number; lng: number };

// Nearest online riders around a point, closest first. The sweeper removes silent riders from
// the GEO set every few seconds; we also re-check freshness here so a rider who went quiet
// between sweeps is never returned.
export async function findNearby(lat: number, lng: number, radiusKm: number, count = 20): Promise<NearbyRider[]> {
  const raw = (await redis.call(
    'GEOSEARCH', GEO_KEY, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', count,
    'WITHDIST', 'WITHCOORD',
  )) as [string, string, [string, string]][];
  if (!raw.length) return [];
  const seen = (await redis.call('ZMSCORE', SEEN_KEY, ...raw.map((r) => r[0]))) as (string | null)[];
  const cutoff = Date.now() - config.riderOfflineSec * 1000;
  return raw
    .map(([id, dist, [lo, la]], i) => ({ id, distance_km: Number(dist), lat: Number(la), lng: Number(lo), seen: Number(seen[i] ?? 0) }))
    .filter((r) => r.seen >= cutoff)
    .map(({ seen: _s, ...r }) => r);
}

// Marks riders offline after riderOfflineSec of silence by removing them from the GEO set.
// A short Redis lock means only one app instance sweeps at a time if we ever run several.
export async function sweepOffline(now = Date.now()) {
  const gotLock = await redis.set('lock:offline-sweep', '1', 'PX', 4000, 'NX');
  if (!gotLock) return [];
  const cutoff = now - config.riderOfflineSec * 1000;
  const stale = await redis.zrangebyscore(SEEN_KEY, 0, cutoff);
  if (!stale.length) return [];
  await redis.multi().zrem(GEO_KEY, ...stale).zrem(SEEN_KEY, ...stale).exec();
  for (const riderId of stale) bus.emit('rider.offline', { riderId });
  return stale;
}

export function startOfflineSweeper(everyMs = 5000) {
  const timer = setInterval(() => {
    sweepOffline().catch((e) => console.error('offline sweep failed', e));
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
