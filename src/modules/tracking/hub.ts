import type { ServerResponse } from 'node:http';
import { createRedis, redis } from '../../lib/redis.js';
import { bus, type OrderChanged } from '../../lib/bus.js';
import { estimateEta } from './eta.js';
import { loadOrderState, type OrderState } from './state.js';

// Realtime fan-out through Redis pub/sub, so it keeps working with several app instances:
//   any instance publishes to channel "track:<orderId>"
//   every instance relays messages to the SSE clients it holds for that order.
//
// Rider pings are the hot path (every 5 s per rider). To stay Postgres-free there, Redis keeps:
//   rider:orders:<riderId>   set of that rider's active order ids
//   track:order:<orderId>    hash with what the ETA needs (status, pickup, drop)
// so a ping costs a couple of Redis reads, an ETA calculation and one PUBLISH.

const CH = 'track:';
const riderOrdersKey = (riderId: string) => `rider:orders:${riderId}`;
const metaKey = (orderId: string) => `track:order:${orderId}`;
const clients = new Map<string, Set<ServerResponse>>();

export function sseWrite(res: ServerResponse, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function snapshotPayload(s: OrderState) {
  return {
    order_id: s.order.id,
    status: s.order.status,
    rider: s.rider,
    eta: s.eta,
    delay: { is_late: s.delay.is_late, minutes_late: s.delay.minutes_late, reason_code: s.delay.reason_code, reason: s.delay.reason },
    updated_at: new Date().toISOString(),
  };
}

async function publish(orderId: string, event: string, data: unknown) {
  await redis.publish(CH + orderId, JSON.stringify({ event, data }));
}

// Keep the Redis caches in step with Postgres for orders that are out for delivery.
export async function syncCache(s: OrderState) {
  const o = s.order;
  const active = (o.status === 'READY' || o.status === 'PICKED_UP') && o.rider_id;
  if (active) {
    await redis
      .multi()
      .sadd(riderOrdersKey(o.rider_id!), o.id)
      .hset(metaKey(o.id), {
        status: o.status,
        pickup_lat: o.pickup_lat,
        pickup_lng: o.pickup_lng,
        drop_lat: o.drop_lat,
        drop_lng: o.drop_lng,
      })
      .expire(metaKey(o.id), 6 * 3600)
      .exec();
  } else {
    if (o.rider_id) await redis.srem(riderOrdersKey(o.rider_id), o.id);
    await redis.del(metaKey(o.id));
  }
}

async function onStatusChange(orderId: string, event: 'status' | 'assigned') {
  const s = await loadOrderState(orderId);
  await syncCache(s);
  await publish(orderId, event, snapshotPayload(s));
  if (s.order.status === 'DELIVERED' || s.order.status === 'CANCELLED') {
    await publish(orderId, 'end', { order_id: orderId, status: s.order.status });
  }
}

async function onRiderLocation(e: { riderId: string; lat: number; lng: number; heading?: number; speed?: number; ts: number }) {
  const orderIds = await redis.smembers(riderOrdersKey(e.riderId));
  for (const orderId of orderIds) {
    const m = await redis.hgetall(metaKey(orderId));
    if (!m.status) continue;
    const eta = estimateEta({
      status: m.status,
      now: new Date(e.ts),
      pickup: { lat: Number(m.pickup_lat), lng: Number(m.pickup_lng) },
      drop: { lat: Number(m.drop_lat), lng: Number(m.drop_lng) },
      riderAssigned: true,
      rider: { lat: e.lat, lng: e.lng, speed: e.speed },
    });
    await publish(orderId, 'location', {
      order_id: orderId,
      status: m.status,
      rider: { id: e.riderId, lat: e.lat, lng: e.lng, heading: e.heading, speed: e.speed, updated_at: new Date(e.ts).toISOString() },
      eta,
    });
  }
}

export function addClient(orderId: string, res: ServerResponse) {
  let set = clients.get(orderId);
  if (!set) clients.set(orderId, (set = new Set()));
  set.add(res);
  return () => {
    set!.delete(res);
    if (!set!.size) clients.delete(orderId);
  };
}

export const clientCount = () => [...clients.values()].reduce((n, s) => n + s.size, 0);

export function startTracking() {
  const sub = createRedis();
  sub.psubscribe(CH + '*').catch((e) => console.error('tracking subscribe failed', e));
  sub.on('pmessage', (_pattern, channel, message) => {
    const set = clients.get(channel.slice(CH.length));
    if (!set?.size) return;
    const { event, data } = JSON.parse(message);
    for (const res of set) sseWrite(res, event, data);
  });

  const safe = (p: Promise<unknown>) => p.catch((e) => console.error('tracking event failed', e));
  const onChanged = (c: OrderChanged) => safe(onStatusChange(c.orderId, 'status'));
  const onAssigned = (e: { orderId: string }) => safe(onStatusChange(e.orderId, 'assigned'));
  const onLoc = (e: Parameters<typeof onRiderLocation>[0]) => safe(onRiderLocation(e));
  bus.on('order.changed', onChanged);
  bus.on('order.assigned', onAssigned);
  bus.on('rider.location', onLoc);

  return async () => {
    bus.off('order.changed', onChanged);
    bus.off('order.assigned', onAssigned);
    bus.off('rider.location', onLoc);
    await sub.quit();
  };
}
