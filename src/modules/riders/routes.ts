import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth } from '../../lib/auth.js';
import { forbidden, notFound } from '../../lib/errors.js';
import { pool } from '../../lib/db.js';
import { config } from '../../config.js';
import { findNearby, getLocation, updateLocation } from './locationStore.js';

const idParams = z.object({ id: z.uuid() });

export const riderRoutes: FastifyPluginAsyncZod = async (app) => {
  // Hot path: called every 5 s by every rider. It touches only Redis, never Postgres.
  // The JWT already proves who the rider is, so there is no database lookup per ping.
  app.post(
    '/api/riders/:id/location',
    {
      preHandler: requireAuth('rider', 'admin'),
      schema: {
        tags: ['riders'],
        summary: 'Rider location ping (every ~5 s)',
        params: idParams,
        body: z.object({
          lat: z.number().min(-90).max(90),
          lng: z.number().min(-180).max(180),
          heading: z.number().min(0).max(360).optional(),
          speed: z.number().min(0).max(100).optional(), // metres per second
        }),
      },
    },
    async (req, reply) => {
      if (req.user.role === 'rider' && req.user.sub !== req.params.id) {
        throw forbidden('Riders can only update their own location');
      }
      await updateLocation(req.params.id, req.body);
      return reply.code(202).send({ ok: true, online: true });
    },
  );

  app.get(
    '/api/riders/nearby',
    {
      preHandler: requireAuth('admin'),
      schema: {
        tags: ['riders'],
        summary: 'Online riders near a point, closest first (ops view)',
        querystring: z.object({
          lat: z.coerce.number().min(-90).max(90),
          lng: z.coerce.number().min(-180).max(180),
          radius_km: z.coerce.number().min(0.1).max(50).default(config.dispatchRadiusKm),
          limit: z.coerce.number().int().min(1).max(100).default(20),
        }),
      },
    },
    async (req) => {
      const q = req.query;
      return { riders: await findNearby(q.lat, q.lng, q.radius_km, q.limit) };
    },
  );

  app.get(
    '/api/riders/:id',
    { preHandler: requireAuth('rider', 'admin'), schema: { tags: ['riders'], params: idParams } },
    async (req) => {
      if (req.user.role === 'rider' && req.user.sub !== req.params.id) throw forbidden();
      const r = await pool.query('SELECT capacity, active_load FROM riders WHERE user_id = $1', [req.params.id]);
      if (!r.rowCount) throw notFound('Rider');
      const location = await getLocation(req.params.id);
      return {
        id: req.params.id,
        capacity: r.rows[0].capacity,
        active_load: r.rows[0].active_load,
        status: location?.online ? 'ONLINE' : 'OFFLINE',
        location,
      };
    },
  );
};
