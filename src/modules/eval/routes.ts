import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { pool, withTx } from '../../lib/db.js';
import { config } from '../../config.js';
import { notFound } from '../../lib/errors.js';
import type { Role } from '../../lib/auth.js';
import { seedLocations } from '../riders/locationStore.js';

// Random point within `km` of a centre (good enough at city scale).
export function jitter(lat: number, lng: number, km: number) {
  const r = km * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  return {
    lat: lat + (r * Math.cos(t)) / 111.32,
    lng: lng + (r * Math.sin(t)) / (111.32 * Math.cos((lat * Math.PI) / 180)),
  };
}

const body = z.object({
  riders: z.number().int().min(0).max(1000).default(0),
  restaurants: z.number().int().min(0).max(500).default(0),
  customers: z.number().int().min(0).max(2000).default(0),
  near: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
  rider_capacity: z.number().int().min(1).max(5).default(2),
});

// Test hook used by the graders' automated tests. Disabled unless ENABLE_EVAL_HOOKS=true.
export const evalRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/eval/actors',
    { schema: { tags: ['eval'], summary: 'Create test actors (needs ENABLE_EVAL_HOOKS=true)', body } },
    async (req, reply) => {
      if (!config.enableEvalHooks) throw notFound('Route');
      const b = req.body;
      const sign = (id: string, role: Role) => app.jwt.sign({ sub: id, role }, { expiresIn: '7d' });

      const out = await withTx(async (tx) => {
        const make = async (role: Role, n: number) => {
          if (!n) return [] as string[];
          const names = Array.from({ length: n }, (_, i) => `eval-${role}-${Date.now()}-${i}`);
          const r = await tx.query<{ id: string }>(
            'INSERT INTO users (role, name) SELECT $1, unnest($2::text[]) RETURNING id',
            [role, names],
          );
          return r.rows.map((x) => x.id);
        };

        const riderIds = await make('rider', b.riders);
        const restIds = await make('restaurant', b.restaurants);
        const custIds = await make('customer', b.customers);

        const riderLocs = riderIds.map(() => jitter(b.near.lat, b.near.lng, 2));
        const restLocs = restIds.map(() => jitter(b.near.lat, b.near.lng, 2));

        if (riderIds.length) {
          await tx.query(
            'INSERT INTO riders (user_id, capacity) SELECT unnest($1::uuid[]), $2',
            [riderIds, b.rider_capacity],
          );
        }
        if (restIds.length) {
          await tx.query(
            'INSERT INTO restaurants (user_id, lat, lng) SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[])',
            [restIds, restLocs.map((l) => l.lat), restLocs.map((l) => l.lng)],
          );
        }
        return { riderIds, riderLocs, restIds, restLocs, custIds };
      });
      // Put new riders on the map straight away; they go offline after 60 s without a ping.
      await seedLocations(out.riderIds.map((id, i) => ({ id, ...out.riderLocs[i] })));

      return reply.code(201).send({
        riders: out.riderIds.map((id, i) => ({
          id,
          token: sign(id, 'rider'),
          capacity: b.rider_capacity,
          location: out.riderLocs[i],
        })),
        restaurants: out.restIds.map((id, i) => ({
          id,
          token: sign(id, 'restaurant'),
          location: out.restLocs[i],
        })),
        customers: out.custIds.map((id) => ({ id, token: sign(id, 'customer') })),
      });
    },
  );

  // Read-only invariant report used after load tests: every count must be 0.
  app.get(
    '/api/eval/integrity',
    {
      schema: {
        tags: ['eval'],
        summary: 'Dispatch invariants straight from the database (all counts should be 0)',
        querystring: z.object({ since: z.iso.datetime().optional() }),
      },
    },
    async (req) => {
      if (!config.enableEvalHooks) throw notFound('Route');
      const since = req.query.since ?? '1970-01-01T00:00:00Z';
      const q = async (sql: string) => (await pool.query(sql, [since])).rows[0].n as number;
      const [doubleAccepted, riderMismatch, twoLiveOffers, overCapacity, loadMismatch, orders, assigned, delivered] =
        await Promise.all([
          q(`SELECT count(*)::int AS n FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' AND created_at >= $1
              GROUP BY order_id HAVING count(*) > 1) x`),
          q(`SELECT count(*)::int AS n FROM orders o LEFT JOIN offers f ON f.order_id = o.id AND f.status = 'ACCEPTED'
              WHERE o.created_at >= $1 AND o.rider_id IS DISTINCT FROM f.rider_id`),
          q(`SELECT count(*)::int AS n FROM (SELECT order_id FROM offers WHERE status = 'PENDING' AND created_at >= $1
              GROUP BY order_id HAVING count(*) > 1) x`),
          q(`SELECT count(*)::int AS n FROM riders WHERE active_load + reserved > capacity AND $1::timestamptz IS NOT NULL`),
          q(`SELECT count(*)::int AS n FROM riders r WHERE $1::timestamptz IS NOT NULL AND r.active_load <>
              (SELECT count(*) FROM orders o WHERE o.rider_id = r.user_id AND o.status IN ('READY','PICKED_UP'))`),
          q(`SELECT count(*)::int AS n FROM orders WHERE created_at >= $1`),
          q(`SELECT count(*)::int AS n FROM orders WHERE created_at >= $1 AND rider_id IS NOT NULL`),
          q(`SELECT count(*)::int AS n FROM orders WHERE created_at >= $1 AND status = 'DELIVERED'`),
        ]);
      const violations = { doubleAccepted, riderMismatch, twoLiveOffers, overCapacity, loadMismatch };
      return {
        ok: Object.values(violations).every((n) => n === 0),
        violations,
        totals: { orders, assigned, delivered },
      };
    },
  );
};
