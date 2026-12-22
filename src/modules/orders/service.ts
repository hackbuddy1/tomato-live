import { createHash } from 'node:crypto';
import { pool, withTx, type Tx } from '../../lib/db.js';
import { AppError, forbidden, notFound } from '../../lib/errors.js';
import type { AuthUser } from '../../lib/auth.js';
import { bus, type OrderChanged } from '../../lib/bus.js';
import { assertTransition, isAllowedNoOp, type OrderStatus } from './stateMachine.js';

export type OrderRow = {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: 'PENDING' | 'PAID';
  items: unknown[];
  total: number;
  pickup_lat: number;
  pickup_lng: number;
  drop_lat: number;
  drop_lng: number;
  cancel_reason: string | null;
  created_at: Date;
  updated_at: Date;
};

export function toOrderJson(o: OrderRow) {
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.drop_lat, lng: o.drop_lng },
    cancel_reason: o.cancel_reason,
    created_at: o.created_at,
    updated_at: o.updated_at,
  };
}

// Stable JSON so {a,b} and {b,a} hash the same.
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export function requestHash(body: unknown) {
  return createHash('sha256').update(stableStringify(body)).digest('hex');
}

export async function addEvent(
  tx: Tx | typeof pool,
  orderId: string,
  type: string,
  opts: { from?: string | null; to?: string | null; actorId?: string | null; data?: object } = {},
) {
  await tx.query(
    'INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, data) VALUES ($1,$2,$3,$4,$5,$6)',
    [orderId, type, opts.from ?? null, opts.to ?? null, opts.actorId ?? null, JSON.stringify(opts.data ?? {})],
  );
}

export type CreateOrderInput = {
  customerId: string;
  restaurantId: string;
  items: unknown[];
  total: number;
  drop?: { lat: number; lng: number };
  idempotencyKey: string;
  hash: string;
};

// Idempotent create. The UNIQUE (customer_id, idempotency_key) constraint is the real guard:
// two identical requests racing each other both hit INSERT ... ON CONFLICT DO NOTHING,
// exactly one row is inserted, and the loser reads the winner's row.
export async function createOrder(input: CreateOrderInput) {
  return withTx(async (tx) => {
    const r = await tx.query('SELECT lat, lng FROM restaurants WHERE user_id = $1', [input.restaurantId]);
    if (!r.rowCount) throw notFound('Restaurant');
    const pickup = r.rows[0];
    // If the client sent no drop location, default to ~1.5 km from the restaurant.
    const drop = input.drop ?? { lat: pickup.lat + 0.0095, lng: pickup.lng + 0.0095 };

    const ins = await tx.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, pickup_lat, pickup_lng,
                           drop_lat, drop_lng, idempotency_key, request_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [
        input.customerId,
        input.restaurantId,
        JSON.stringify(input.items),
        input.total,
        pickup.lat,
        pickup.lng,
        drop.lat,
        drop.lng,
        input.idempotencyKey,
        input.hash,
      ],
    );
    if (ins.rowCount) {
      const order = ins.rows[0];
      await addEvent(tx, order.id, 'ORDER_PLACED', { to: 'PLACED', actorId: input.customerId });
      return { order, created: true };
    }
    const existing = await tx.query<OrderRow & { request_hash: string }>(
      'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
      [input.customerId, input.idempotencyKey],
    );
    const order = existing.rows[0];
    if (order.request_hash !== input.hash) {
      throw new AppError(
        422,
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used with a different request body',
      );
    }
    return { order, created: false };
  });
}

export async function getOrderRow(id: string) {
  const r = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
  if (!r.rowCount) throw notFound('Order');
  return r.rows[0];
}

export function assertCanView(o: OrderRow, user: AuthUser) {
  const ok =
    user.role === 'admin' ||
    (user.role === 'customer' && o.customer_id === user.sub) ||
    (user.role === 'restaurant' && o.restaurant_id === user.sub) ||
    (user.role === 'rider' && o.rider_id === user.sub);
  if (!ok) throw forbidden('You cannot view this order');
}

// Status change. SELECT ... FOR UPDATE locks the row, so two concurrent transitions on
// the same order run one after the other and the second sees the first's result.
export async function transitionOrder(id: string, to: OrderStatus, user: AuthUser, reason?: string) {
  const { order, change } = await withTx(async (tx) => {
    const r = await tx.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
    if (!r.rowCount) throw notFound('Order');
    const current = r.rows[0];
    if (isAllowedNoOp(current, to, user)) return { order: current, change: null };
    assertTransition(current, to, user);

    const upd = await tx.query<OrderRow>(
      `UPDATE orders SET status = $2, updated_at = now(),
              cancel_reason = CASE WHEN $2 = 'CANCELLED' THEN $3 ELSE cancel_reason END
       WHERE id = $1 RETURNING *`,
      [id, to, reason ?? null],
    );
    // A cancelled order withdraws its live offer and frees that rider's reserved slot.
    if (to === 'CANCELLED') {
      const withdrawn = await tx.query(
        "UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id",
        [id],
      );
      for (const w of withdrawn.rows) {
        await tx.query('UPDATE riders SET reserved = reserved - 1 WHERE user_id = $1 AND reserved > 0', [w.rider_id]);
      }
    }
    // Finished or cancelled orders free one slot of the rider's capacity.
    if ((to === 'DELIVERED' || to === 'CANCELLED') && current.rider_id) {
      await tx.query('UPDATE riders SET active_load = active_load - 1 WHERE user_id = $1 AND active_load > 0', [
        current.rider_id,
      ]);
    }
    await addEvent(tx, id, `STATUS_${to}`, {
      from: current.status,
      to,
      actorId: user.sub,
      data: reason ? { reason } : {},
    });
    const change: OrderChanged | null = { orderId: id, from: current.status, to, riderId: current.rider_id };
    return { order: upd.rows[0], change };
  });
  if (change) bus.emit('order.changed', change); // after commit, never before
  return order;
}
