import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth } from '../../lib/auth.js';
import { forbidden } from '../../lib/errors.js';
import { bus } from '../../lib/bus.js';
import { getOrderRow, toOrderJson } from '../orders/service.js';
import { acceptOffer, endOffer, listOffers, measureSurge } from './service.js';
import { findNearby } from '../riders/locationStore.js';
import { config } from '../../config.js';

const riderParams = z.object({ id: z.uuid() });
const offerParams = z.object({ id: z.uuid(), offerId: z.uuid() });

export const dispatchRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: requireAuth('rider', 'admin'),
      schema: { tags: ['dispatch'], summary: "A rider's live offers (not yet expired)", params: riderParams },
    },
    async (req) => {
      if (req.user.role === 'rider' && req.user.sub !== req.params.id) throw forbidden();
      return { offers: await listOffers(req.params.id) };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: requireAuth('rider'),
      schema: {
        tags: ['dispatch'],
        summary: 'Accept an offer within 30 s (409 OFFER_EXPIRED if too late)',
        params: offerParams,
      },
    },
    async (req) => {
      if (req.user.sub !== req.params.id) throw forbidden('Riders can only accept their own offers');
      const r = await acceptOffer(req.params.id, req.params.offerId);
      return { accepted: true, order: toOrderJson(await getOrderRow(r.orderId)) };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/reject',
    {
      preHandler: requireAuth('rider'),
      schema: { tags: ['dispatch'], summary: 'Decline an offer so it moves to the next rider', params: offerParams },
    },
    async (req) => {
      if (req.user.sub !== req.params.id) throw forbidden('Riders can only reject their own offers');
      const orderId = await endOffer(req.params.offerId, 'rejected', req.params.id);
      if (orderId && orderId !== 'early') bus.emit('order.needs_rider', { orderId });
      return { rejected: Boolean(orderId) };
    },
  );

  app.get(
    '/api/surge',
    {
      preHandler: requireAuth(),
      schema: {
        tags: ['dispatch'],
        summary: 'Demand vs supply around a point: normal / busy / surge, with a price multiplier',
        querystring: z.object({
          lat: z.coerce.number().min(-90).max(90),
          lng: z.coerce.number().min(-180).max(180),
          radius_km: z.coerce.number().min(0.5).max(20).default(config.dispatchRadiusKm),
        }),
      },
    },
    async (req) => {
      const { lat, lng, radius_km } = req.query;
      const riders = await findNearby(lat, lng, radius_km, 200);
      return { ...(await measureSurge(lat, lng, radius_km, riders.map((r) => r.id))), online_riders: riders.length };
    },
  );
};
