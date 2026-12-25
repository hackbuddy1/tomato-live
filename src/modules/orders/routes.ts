import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';
import { pool } from '../../lib/db.js';
import { STATUSES } from './stateMachine.js';
import {
  assertCanView,
  createOrder,
  getOrderRow,
  requestHash,
  toOrderJson,
  transitionOrder,
  type OrderRow,
} from './service.js';

const point = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });

// Lenient on field names (qty/quantity, dropoff/delivery_location) so different
// clients work, strict on types and ranges.
const item = z.looseObject({
  name: z.string().max(200).optional(),
  menu_item_id: z.string().max(100).optional(),
  quantity: z.number().int().min(1).max(100).optional(),
  qty: z.number().int().min(1).max(100).optional(),
  price: z.number().min(0).max(100000).optional(),
});

const createBody = z
  .object({
    restaurant_id: z.uuid(),
    customer_id: z.uuid().optional(), // only used when an admin creates on behalf of a customer
    items: z.array(item).min(1).max(50).optional(),
    total: z.number().min(0).max(1_000_000).optional(),
    dropoff: point.optional(),
    delivery_location: point.optional(),
    delivery_lat: z.number().min(-90).max(90).optional(),
    delivery_lng: z.number().min(-180).max(180).optional(),
  });
// Items and total are both optional: an order with no prices gets total 0, and the payment
// webhook then sets the total from the amount paid (see payments/service.ts).

const idParams = z.object({ id: z.uuid() });

export const orderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/orders',
    {
      preHandler: requireAuth('customer', 'admin'),
      schema: {
        tags: ['orders'],
        summary: 'Create an order (idempotent per Idempotency-Key)',
        headers: z.looseObject({ 'idempotency-key': z.string().min(1).max(200) }),
        body: createBody,
      },
    },
    async (req, reply) => {
      const b = req.body;
      let customerId = req.user.sub;
      if (req.user.role === 'admin') {
        if (!b.customer_id) throw new AppError(400, 'VALIDATION_ERROR', 'Admin must pass customer_id');
        customerId = b.customer_id;
      }
      const items = (b.items ?? []).map(({ qty, ...i }) => ({ ...i, quantity: i.quantity ?? qty ?? 1 }));
      const itemsTotal = items.reduce((s, i) => s + (i.price ?? 0) * i.quantity, 0);
      // Server computes the total from prices; an explicit total is used only when no prices were sent.
      const total = Math.round((itemsTotal > 0 ? itemsTotal : (b.total ?? 0)) * 100) / 100;
      const drop =
        b.dropoff ??
        b.delivery_location ??
        (b.delivery_lat !== undefined && b.delivery_lng !== undefined
          ? { lat: b.delivery_lat, lng: b.delivery_lng }
          : undefined);

      const { order, created } = await createOrder({
        customerId,
        restaurantId: b.restaurant_id,
        items,
        total,
        drop,
        idempotencyKey: req.headers['idempotency-key'],
        hash: requestHash(b),
      });
      if (!created) reply.header('Idempotent-Replayed', 'true');
      return reply.code(created ? 201 : 200).send(toOrderJson(order));
    },
  );

  app.get(
    '/api/orders/:id',
    { preHandler: requireAuth(), schema: { tags: ['orders'], params: idParams } },
    async (req) => {
      const o = await getOrderRow(req.params.id);
      assertCanView(o, req.user);
      return toOrderJson(o);
    },
  );

  app.get(
    '/api/orders/:id/events',
    {
      preHandler: requireAuth(),
      schema: { tags: ['orders'], summary: 'Order timeline', params: idParams },
    },
    async (req) => {
      const o = await getOrderRow(req.params.id);
      assertCanView(o, req.user);
      const ev = await pool.query(
        'SELECT type, from_status, to_status, data, created_at FROM order_events WHERE order_id = $1 ORDER BY id',
        [o.id],
      );
      return { events: ev.rows };
    },
  );

  app.get(
    '/api/orders',
    {
      preHandler: requireAuth(),
      schema: {
        tags: ['orders'],
        summary: 'List my orders (admin sees all)',
        querystring: z.object({
          status: z.enum(STATUSES).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(20),
        }),
      },
    },
    async (req) => {
      const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[
        req.user.role
      ];
      const where: string[] = [];
      const args: unknown[] = [];
      if (col) {
        args.push(req.user.sub);
        where.push(`${col} = $${args.length}`);
      }
      if (req.query.status) {
        args.push(req.query.status);
        where.push(`status = $${args.length}`);
      }
      args.push(req.query.limit);
      const r = await pool.query<OrderRow>(
        `SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY created_at DESC LIMIT $${args.length}`,
        args,
      );
      return { orders: r.rows.map(toOrderJson) };
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      preHandler: requireAuth(),
      schema: {
        tags: ['orders'],
        summary: 'Move an order through the state machine',
        params: idParams,
        body: z.object({
          status: z
            .string()
            .transform((s) => s.toUpperCase())
            .pipe(z.enum(STATUSES)),
          reason: z.string().max(500).optional(),
        }),
      },
    },
    async (req) => {
      const o = await transitionOrder(req.params.id, req.body.status, req.user, req.body.reason);
      return toOrderJson(o);
    },
  );
};
