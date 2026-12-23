import { pool } from '../../lib/db.js';
import type { AuthUser } from '../../lib/auth.js';
import { assertCanView, getOrderRow } from '../orders/service.js';
import { haversineKm } from '../tracking/eta.js';
import { loadOrderState } from '../tracking/state.js';

// The only way the model can learn anything is by calling these tools. Each one reads real data
// and checks that the asking user may see that order, so a prompt like "show me order X" for
// someone else's order gets an error, not data.
export const toolDeclarations = [
  {
    name: 'get_order_status',
    description: 'Current status, payment status, items, total and whether a rider is assigned. Call this first.',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_order_timeline',
    description: 'Every event in the order history with timestamps (placed, paid, ready, offers, assigned, picked up...).',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_rider_location',
    description: "The assigned rider's latest location, when it was updated, whether they are online, and distances.",
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_eta',
    description: 'Estimated minutes until delivery and the breakdown by phase.',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_delay_analysis',
    description: 'Whether the order is late, by how much, and the classified reason.',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'list_recent_orders',
    description: "The asking customer's 5 most recent orders with their statuses.",
    parameters: { type: 'object', properties: {} },
  },
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function stateFor(orderId: unknown, user: AuthUser) {
  if (typeof orderId !== 'string' || !UUID.test(orderId)) throw new Error('order_id must be a valid order id');
  const row = await getOrderRow(orderId);
  assertCanView(row, user);
  return loadOrderState(orderId);
}

export async function runTool(name: string, args: Record<string, unknown>, user: AuthUser): Promise<unknown> {
  try {
    if (name === 'list_recent_orders') {
      const r = await pool.query(
        'SELECT id, status, total, created_at FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 5',
        [user.sub],
      );
      return { orders: r.rows };
    }
    const s = await stateFor(args.order_id, user);
    const o = s.order;
    switch (name) {
      case 'get_order_status':
        return {
          order_id: o.id,
          status: o.status,
          payment_status: o.payment_status,
          total: o.total,
          items: o.items,
          rider_assigned: Boolean(o.rider_id),
          cancel_reason: o.cancel_reason,
          placed_at: o.created_at,
        };
      case 'get_order_timeline':
        return { events: s.events.map((e) => ({ type: e.type, at: e.created_at })) };
      case 'get_rider_location': {
        if (!s.rider) return { rider_assigned: false };
        const loc = s.rider.location;
        if (!loc) return { rider_assigned: true, location_available: false };
        return {
          rider_assigned: true,
          online: loc.online,
          updated_at: loc.updated_at,
          km_to_restaurant: Math.round(haversineKm(loc, { lat: o.pickup_lat, lng: o.pickup_lng }) * 10) / 10,
          km_to_customer: Math.round(haversineKm(loc, { lat: o.drop_lat, lng: o.drop_lng }) * 10) / 10,
        };
      }
      case 'get_eta':
        return s.eta;
      case 'get_delay_analysis':
        return s.delay;
      default:
        return { error: `Unknown tool ${name}` };
    }
  } catch (e) {
    return { error: (e as Error).message };
  }
}
