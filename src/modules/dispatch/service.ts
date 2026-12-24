import { pool, withTx, type Tx } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import { config } from '../../config.js';
import { addEvent } from '../orders/service.js';
import { findNearby } from '../riders/locationStore.js';
import { bus } from '../../lib/bus.js';
import { rankCandidates, surgeLevel, type Surge, type Trip } from './surge.js';

// HOW DOUBLE ASSIGNMENT IS PREVENTED (four layers, each enough on its own for its case):
// 1. Every write path locks the order row first (SELECT ... FOR UPDATE), so work on one order is
//    serialised: two workers dispatching the same order, or an accept racing an expiry, take turns.
// 2. A partial UNIQUE index allows only one PENDING offer per order, so an order is never
//    offered to two riders at once.
// 3. A partial UNIQUE index allows only one ACCEPTED offer per order, and the assignment is
//    "UPDATE orders SET rider_id = $1 WHERE id = $2 AND rider_id IS NULL": a second winner is impossible.
// 4. Capacity is reserved with a conditional UPDATE ("... WHERE active_load + reserved < capacity"),
//    which Postgres evaluates under a row lock, plus a CHECK constraint, so a rider can never
//    hold more than capacity, even with many orders being dispatched in parallel.
// Lock order is always: order row, then offer row, then rider row. A fixed order means no deadlocks.

export type OfferRow = {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REJECTED' | 'CANCELLED';
  distance_km: number | null;
  created_at: Date;
  expires_at: Date;
};

// A rider who let an offer expire, or rejected it, is skipped for this long before being asked again.
const RE_OFFER_COOLDOWN_SEC = 90;

export type DispatchResult =
  | { status: 'offered'; offer: OfferRow }
  | { status: 'no_rider' }
  | { status: 'skip'; reason: string };

// Everything dispatch needs to rank riders, in ONE database round trip (this runs for every
// offer, so on a small instance the number of queries matters):
//   demand = READY orders waiting for a rider near the restaurant
//   supply = free capacity slots of the online riders the GEO query found
//   active = those riders' current orders that are not picked up yet (for batching)
type ActiveOrder = Trip & { orderId: string };

export async function dispatchContext(lat: number, lng: number, radiusKm: number, riderIds: string[]) {
  const d = radiusKm / 111;
  const dLng = radiusKm / (111 * Math.cos((lat * Math.PI) / 180));
  const r = await pool.query(
    `SELECT
       (SELECT count(*)::int FROM orders
         WHERE status = 'READY' AND rider_id IS NULL
           AND pickup_lat BETWEEN $1 AND $2 AND pickup_lng BETWEEN $3 AND $4) AS demand,
       (SELECT COALESCE(sum(capacity - active_load - reserved), 0)::int FROM riders
         WHERE user_id = ANY($5::uuid[])) AS supply,
       (SELECT COALESCE(json_agg(json_build_object(
           'id', id, 'rider_id', rider_id, 'pickup_lat', pickup_lat, 'pickup_lng', pickup_lng,
           'drop_lat', drop_lat, 'drop_lng', drop_lng)), '[]'::json)
         FROM orders WHERE rider_id = ANY($5::uuid[]) AND status = 'READY') AS active`,
    [lat - d, lat + d, lng - dLng, lng + dLng, riderIds],
  );
  const row = r.rows[0];
  const activeByRider = new Map<string, ActiveOrder[]>();
  for (const a of row.active as Record<string, any>[]) {
    const list = activeByRider.get(a.rider_id) ?? [];
    list.push({ orderId: a.id, pickup: { lat: a.pickup_lat, lng: a.pickup_lng }, drop: { lat: a.drop_lat, lng: a.drop_lng } });
    activeByRider.set(a.rider_id, list);
  }
  return { surge: surgeLevel(row.demand, row.supply), activeByRider };
}

export async function measureSurge(lat: number, lng: number, radiusKm: number, riderIds: string[]): Promise<Surge> {
  return (await dispatchContext(lat, lng, radiusKm, riderIds)).surge;
}

export async function createOfferForOrder(orderId: string, attempt = 0): Promise<DispatchResult> {
  const pre = await pool.query(
    'SELECT status, rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders WHERE id = $1',
    [orderId],
  );
  const o = pre.rows[0];
  if (!o || o.status !== 'READY' || o.rider_id) return { status: 'skip', reason: 'not dispatchable' };

  // Nearest online riders from Redis GEO. Widen the radius after a few empty attempts.
  let radius = attempt >= 3 ? config.dispatchRadiusKm * 2 : config.dispatchRadiusKm;
  let candidates = await findNearby(o.pickup_lat, o.pickup_lng, radius, 30);
  if (!candidates.length) return { status: 'no_rider' };

  // Surge-aware: when demand outruns free riders nearby, look a little further straight away.
  let ctx = await dispatchContext(o.pickup_lat, o.pickup_lng, radius, candidates.map((c) => c.id));
  if (ctx.surge.level === 'surge' && attempt < 3) {
    radius = config.dispatchRadiusKm * 1.5;
    candidates = await findNearby(o.pickup_lat, o.pickup_lng, radius, 30);
    ctx = await dispatchContext(o.pickup_lat, o.pickup_lng, radius, candidates.map((c) => c.id));
  }
  const surge = ctx.surge;

  // Batching: riders whose current order (not yet picked up) shares this route rank higher.
  const next: Trip = { pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, drop: { lat: o.drop_lat, lng: o.drop_lng } };
  const ranked = rankCandidates(candidates, ctx.activeByRider, next, surge);

  return withTx(async (tx) => {
    const locked = await tx.query('SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const cur = locked.rows[0];
    if (!cur || cur.status !== 'READY' || cur.rider_id) return { status: 'skip', reason: 'not dispatchable' };

    const pending = await tx.query("SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
    if (pending.rowCount) return { status: 'skip', reason: 'offer already pending' };

    const recent = await tx.query(
      `SELECT rider_id FROM offers WHERE order_id = $1 AND created_at > now() - make_interval(secs => $2)`,
      [orderId, RE_OFFER_COOLDOWN_SEC],
    );
    const skip = new Set(recent.rows.map((r) => r.rider_id));

    for (const c of ranked) {
      if (skip.has(c.id)) continue;
      // Reserve one capacity slot. Succeeds only if the rider still has room: atomic under a row lock.
      const reserved = await tx.query(
        `UPDATE riders SET reserved = reserved + 1
         WHERE user_id = $1 AND active_load + reserved < capacity
         RETURNING user_id`,
        [c.id],
      );
      if (!reserved.rowCount) continue;

      const ins = await tx.query<OfferRow>(
        `INSERT INTO offers (order_id, rider_id, distance_km, expires_at, batch_with, surge_level)
         VALUES ($1, $2, $3, now() + make_interval(secs => $4), $5, $6)
         RETURNING *`,
        [orderId, c.id, c.distance_km, config.offerTimeoutSec, c.batch_with, surge.level],
      );
      await addEvent(tx, orderId, 'OFFER_SENT', {
        data: {
          offer_id: ins.rows[0].id,
          rider_id: c.id,
          distance_km: c.distance_km,
          attempt,
          surge: surge.level,
          surge_ratio: surge.ratio,
          ...(c.batch_with ? { batched_with: c.batch_with } : {}),
        },
      });
      return { status: 'offered', offer: ins.rows[0] };
    }
    return { status: 'no_rider' };
  });
}

async function releaseReservation(tx: Tx, riderId: string) {
  await tx.query('UPDATE riders SET reserved = reserved - 1 WHERE user_id = $1 AND reserved > 0', [riderId]);
}

// Locks order then offer (the fixed lock order) and returns both, or null if the offer is unknown.
async function lockOfferAndOrder(tx: Tx, offerId: string) {
  const head = await tx.query('SELECT order_id FROM offers WHERE id = $1', [offerId]);
  if (!head.rowCount) return null;
  const order = (await tx.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [head.rows[0].order_id])).rows[0];
  const offer = (
    await tx.query<OfferRow & { expired: boolean }>(
      'SELECT *, expires_at <= now() AS expired FROM offers WHERE id = $1 FOR UPDATE',
      [offerId],
    )
  ).rows[0];
  return { order, offer };
}

export async function acceptOffer(riderId: string, offerId: string) {
  const out = await withTx(async (tx) => {
    const locked = await lockOfferAndOrder(tx, offerId);
    if (!locked || locked.offer.rider_id !== riderId) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'No such offer for this rider');
    }
    const { order, offer } = locked;

    if (offer.status === 'ACCEPTED') return { kind: 'already' as const, orderId: order.id }; // safe retry
    if (offer.status !== 'PENDING') {
      return { kind: 'gone' as const, orderId: order.id, status: offer.status };
    }
    // LATE ACCEPT: the 30 s window has passed. The database clock decides, not the client.
    // We expire the offer here (in case the timer has not fired yet), free the rider's slot,
    // and the order goes to the next rider. The late rider gets 409 OFFER_EXPIRED.
    if (offer.expired) {
      await tx.query("UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1", [offerId]);
      await releaseReservation(tx, riderId);
      await addEvent(tx, order.id, 'OFFER_EXPIRED', { data: { offer_id: offerId, rider_id: riderId, late_accept: true } });
      return { kind: 'late' as const, orderId: order.id };
    }

    await tx.query("UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1", [offerId]);
    // Turn the reservation into real load in one statement; the CHECK constraint still guards it.
    const load = await tx.query(
      `UPDATE riders SET reserved = reserved - 1, active_load = active_load + 1
       WHERE user_id = $1 AND reserved > 0 RETURNING user_id`,
      [riderId],
    );
    const assign = await tx.query(
      "UPDATE orders SET rider_id = $1, updated_at = now() WHERE id = $2 AND rider_id IS NULL AND status = 'READY'",
      [riderId, order.id],
    );
    if (load.rowCount !== 1 || assign.rowCount !== 1) {
      // Should be unreachable given the locks above; roll everything back rather than half-assign.
      throw new AppError(409, 'ORDER_UNAVAILABLE', 'Order can no longer be assigned');
    }
    await addEvent(tx, order.id, 'RIDER_ASSIGNED', { actorId: riderId, data: { offer_id: offerId, rider_id: riderId } });
    return { kind: 'accepted' as const, orderId: order.id };
  });

  if (out.kind === 'late') {
    bus.emit('order.needs_rider', { orderId: out.orderId }); // after commit: offer it to the next rider
    throw new AppError(409, 'OFFER_EXPIRED', 'The 30 second window for this offer has passed', {
      order_id: out.orderId,
    });
  }
  if (out.kind === 'gone') {
    // The timer may already have expired it: a late accept reads the same either way.
    if (out.status === 'EXPIRED') {
      throw new AppError(409, 'OFFER_EXPIRED', 'The 30 second window for this offer has passed', { order_id: out.orderId });
    }
    throw new AppError(409, 'OFFER_NOT_AVAILABLE', `This offer is ${out.status.toLowerCase()}`, { status: out.status });
  }
  if (out.kind === 'accepted') bus.emit('order.assigned', { orderId: out.orderId, riderId });
  return { orderId: out.orderId, riderId, newlyAssigned: out.kind === 'accepted' };
}

// Ends a pending offer without assignment and frees the rider's slot.
// Returns the order id if it now needs a new rider, 'early' if a timeout fired too soon, or null.
export async function endOffer(
  offerId: string,
  reason: 'timeout' | 'rejected' | 'rider_offline',
  riderId?: string,
): Promise<string | 'early' | null> {
  return withTx(async (tx) => {
    const locked = await lockOfferAndOrder(tx, offerId);
    if (!locked) return null;
    const { order, offer } = locked;
    if (riderId && offer.rider_id !== riderId) throw new AppError(404, 'OFFER_NOT_FOUND', 'No such offer for this rider');
    if (offer.status !== 'PENDING') return null;
    if (reason === 'timeout' && !offer.expired) return 'early';

    const status = reason === 'rejected' ? 'REJECTED' : 'EXPIRED';
    await tx.query('UPDATE offers SET status = $2, responded_at = now() WHERE id = $1', [offerId, status]);
    await releaseReservation(tx, offer.rider_id);
    await addEvent(tx, order.id, `OFFER_${status}`, { data: { offer_id: offerId, rider_id: offer.rider_id, reason } });
    return order.id as string;
  });
}

export async function listOffers(riderId: string) {
  const r = await pool.query(
    `SELECT f.id AS offer_id, f.order_id, f.expires_at, f.distance_km, f.batch_with, f.surge_level,
            o.total, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng
     FROM offers f JOIN orders o ON o.id = f.order_id
     WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
     ORDER BY f.created_at`,
    [riderId],
  );
  return r.rows.map((x) => ({
    offer_id: x.offer_id,
    order_id: x.order_id,
    expires_at: x.expires_at,
    distance_km: x.distance_km,
    batch_with: x.batch_with, // set when this order shares a route with one the rider already has
    surge: x.surge_level,
    total: x.total,
    pickup: { lat: x.pickup_lat, lng: x.pickup_lng },
    dropoff: { lat: x.drop_lat, lng: x.drop_lng },
  }));
}

// Safety net queries for the reconciler (Postgres is the source of truth, the queue is not).
export async function overdueOfferIds(limit = 200) {
  const r = await pool.query(
    "SELECT id FROM offers WHERE status = 'PENDING' AND expires_at < now() - interval '2 seconds' LIMIT $1",
    [limit],
  );
  return r.rows.map((x) => x.id as string);
}

export async function unassignedReadyOrderIds(limit = 500) {
  const r = await pool.query(
    `SELECT o.id FROM orders o
     WHERE o.status = 'READY' AND o.rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
     LIMIT $1`,
    [limit],
  );
  return r.rows.map((x) => x.id as string);
}

export async function pendingOfferIdsForRider(riderId: string) {
  const r = await pool.query("SELECT id FROM offers WHERE rider_id = $1 AND status = 'PENDING'", [riderId]);
  return r.rows.map((x) => x.id as string);
}
