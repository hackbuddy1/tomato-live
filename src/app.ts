import Fastify, { type FastifyError } from 'fastify';
import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { config } from './config.js';
import { AppError } from './lib/errors.js';
import { pool } from './lib/db.js';
import { authRoutes } from './modules/auth/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { dispatchRoutes } from './modules/dispatch/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { redis } from './lib/redis.js';
import { registerRateLimit } from './lib/rateLimit.js';

export async function buildApp() {
  const app = Fastify({
    logger: process.env.NODE_ENV === 'test' ? false : { level: process.env.LOG_LEVEL ?? 'info' },
    // On the 0.1-CPU free instance, a log line per request costs real CPU under load,
    // so production logs only warnings and errors (set LOG_REQUESTS=true to see every request).
    disableRequestLogging: process.env.NODE_ENV === 'production' && process.env.LOG_REQUESTS !== 'true',
    // keep the raw body available later for webhook signature checks
    bodyLimit: 256 * 1024,
    // Open SSE streams would otherwise keep the server from shutting down on redeploy.
    forceCloseConnections: true,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        description: 'Order dispatch and live tracking backend',
        version: '1.0.0',
      },
      components: {
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
      security: [{ bearerAuth: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(jwt, { secret: config.jwtSecret });
  if (process.env.DISABLE_RATE_LIMIT !== 'true') registerRateLimit(app);

  // One error format everywhere: { error: { code, message, details? } }
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({
        error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
      });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: err.validation.map((v) => ({
            in: err.validationContext,
            path: v.instancePath || '/',
            message: v.message,
          })),
        },
      });
    }
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error(err);
    return reply.code(status).send({
      error: {
        code: status >= 500 ? 'INTERNAL_ERROR' : (err.code ?? 'BAD_REQUEST'),
        message: status >= 500 ? 'Something went wrong' : err.message,
      },
    });
  });

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url} not found` } }),
  );

  app.get('/', { schema: { hide: true } }, async () => ({
    name: 'Tomato Live API',
    docs: '/docs',
    health: '/health',
  }));

  const redisPing = () =>
    Promise.race([
      redis.ping().then(() => true).catch(() => false),
      new Promise<boolean>((r) => setTimeout(() => r(false), 1000)),
    ]);

  // Liveness check for Render and the uptime pinger. It deliberately does NOT query Postgres:
  // Render calls it every few seconds, and a query each time would keep the free Neon database
  // awake around the clock and use up its monthly compute allowance.
  app.get('/health', { schema: { hide: true } }, async () => ({ ok: true, redis: await redisPing() }));

  // Full check including the database, for humans and the live-check script.
  app.get('/health/deep', { schema: { hide: true } }, async () => {
    await pool.query('SELECT 1');
    return { ok: true, db: true, redis: await redisPing() };
  });

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(evalRoutes);
  await app.register(riderRoutes);
  await app.register(dispatchRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);
  await app.register(paymentRoutes);

  return app;
}
