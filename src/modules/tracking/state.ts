import { pool } from '../../lib/db.js';
import { notFound } from '../../lib/errors.js';
import { getLocation } from '../riders/locationStore.js';
import type { OrderRow } from '../orders/service.js';
import { estimateEta } from './eta.js';
import { classifyDelay, type TimelineEvent } from '../support/delay.js';

// Everything known about one order right now, read from the real data:
// Postgres for the order and its timeline, Redis for the rider's live location.
// Used by the SSE snapshot, the AI support tools and the ops delay report.
export async function loadOrderState(orderId: string, now = new Date()) {
  const r = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (!r.rowCount) throw notFound('Order');
  const order = r.rows[0];
  const ev = await pool.query<TimelineEvent>(
    'SELECT type, created_at, data FROM order_events WHERE order_id = $1 ORDER BY id',
    [orderId],
  );
  return buildState(order, ev.rows, now);
}

export async function buildState(order: OrderRow, events: TimelineEvent[], now = new Date()) {
  const active = order.status === 'READY' || order.status === 'PICKED_UP';
  const loc = order.rider_id && active ? await getLocation(order.rider_id) : null;
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const acceptedAt = events.find((e) => e.type === 'STATUS_ACCEPTED')?.created_at ?? null;

  const eta = estimateEta({
    status: order.status,
    now,
    pickup,
    drop,
    acceptedAt,
    riderAssigned: Boolean(order.rider_id),
    rider: loc ? { lat: loc.lat, lng: loc.lng, speed: loc.speed } : null,
  });
  const delay = classifyDelay({
    status: order.status,
    created_at: order.created_at,
    pickup,
    drop,
    events,
    riderOnline: order.rider_id && active ? Boolean(loc?.online) : null,
    etaAt: eta.eta_at,
    now,
  });
  return {
    order,
    events,
    rider: order.rider_id
      ? { id: order.rider_id, location: loc ? { lat: loc.lat, lng: loc.lng, heading: loc.heading, speed: loc.speed, updated_at: loc.updated_at, online: loc.online } : null }
      : null,
    eta,
    delay,
  };
}

export type OrderState = Awaited<ReturnType<typeof loadOrderState>>;
