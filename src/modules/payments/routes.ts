import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { config } from '../../config.js';
import { AppError } from '../../lib/errors.js';
import { toOrderJson } from '../orders/service.js';
import { sha256, verifySignature } from './signature.js';
import { processPaymentEvent } from './service.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

const eventBody = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.looseObject({
    order_id: z.string().min(1).max(100),
    amount: z.number().min(0).optional(),
  }),
});

// Encapsulated plugin: only routes in here keep the raw body. The signature is an HMAC of
// the exact bytes sent, so we must verify against the raw string, not re-serialised JSON.
export const paymentRoutes: FastifyPluginAsyncZod = async (app) => {
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body as string;
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(new AppError(400, 'INVALID_JSON', 'Body is not valid JSON'), undefined);
    }
  });

  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['payments'],
        summary: 'Mock payment provider webhook (HMAC-signed)',
        security: [],
        headers: z.looseObject({ 'x-signature': z.string().optional() }),
        body: eventBody,
      },
      // Verify the signature before schema validation, so a forged request gets 401 whatever its body.
      preValidation: async (req) => {
        const header = req.headers['x-signature'];
        verifySignature(typeof header === 'string' ? header : undefined, req.rawBody ?? '', config.webhookSecret);
      },
    },
    async (req) => {
      const sigHash = sha256(String(req.headers['x-signature']));
      const out = await processPaymentEvent(req.body, sigHash);
      if (out.result === 'processed') return { received: true, order: toOrderJson(out.order) };
      return { received: true, [out.result]: true };
    },
  );
};
