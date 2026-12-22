import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { withTx } from '../../lib/db.js';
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
};
