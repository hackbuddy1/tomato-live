import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AuthUser } from '../../lib/auth.js';
import { unauthorized } from '../../lib/errors.js';
import { assertCanView, getOrderRow } from '../orders/service.js';
import { loadOrderState } from './state.js';
import { addClient, snapshotPayload, sseWrite, syncCache } from './hub.js';

export const trackingRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['tracking'],
        summary: 'Live tracking stream (Server-Sent Events)',
        description:
          'Events: snapshot (on connect), status, assigned, location (every rider ping, with a fresh ETA), end. ' +
          'Browsers cannot set headers on EventSource, so the JWT may also be passed as ?token=.',
        params: z.object({ id: z.uuid() }),
        querystring: z.object({ token: z.string().optional() }),
      },
    },
    async (req, reply) => {
      // Accept the token from the Authorization header or the ?token= query parameter.
      const raw = req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? req.query.token;
      let user: AuthUser;
      try {
        user = app.jwt.verify<AuthUser>(raw ?? '');
      } catch {
        throw unauthorized();
      }
      const order = await getOrderRow(req.params.id);
      assertCanView(order, user);
      const state = await loadOrderState(order.id);
      await syncCache(state); // also repairs the Redis cache after a Redis restart

      reply.hijack(); // we write the streaming response ourselves
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no', // stop proxies from buffering the stream
        'access-control-allow-origin': '*',
      });
      res.write('retry: 3000\n\n'); // browsers reconnect after 3 s if the connection drops
      sseWrite(res, 'snapshot', snapshotPayload(state));

      const remove = addClient(order.id, res);
      // A comment line every 15 s keeps idle proxies (Render's included) from closing the stream.
      const heartbeat = setInterval(() => res.write(`: ping ${Date.now()}\n\n`), 15_000);
      const cleanup = () => {
        clearInterval(heartbeat);
        remove();
      };
      req.raw.on('close', cleanup);
      res.on('error', cleanup);
    },
  );
};
