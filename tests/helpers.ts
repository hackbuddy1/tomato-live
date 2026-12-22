import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { pool } from '../src/lib/db.js';
import { redis } from '../src/lib/redis.js';

export async function setupApp(): Promise<FastifyInstance> {
  await migrate();
  await pool.query('TRUNCATE users, orders, order_events, payment_events, offers CASCADE');
  await redis.flushdb();
  const app = await buildApp();
  await app.ready();
  return app;
}

export async function createActors(app: FastifyInstance, riders = 2, restaurants = 1, customers = 1) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { riders, restaurants, customers, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 },
  });
  return res.json() as {
    riders: { id: string; token: string; capacity: number }[];
    restaurants: { id: string; token: string }[];
    customers: { id: string; token: string }[];
  };
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });

export async function teardown(app: FastifyInstance) {
  await app.close();
  await redis.quit();
  await pool.end();
}
