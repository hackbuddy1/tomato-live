import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupApp, teardown } from './helpers.js';
import { pool } from '../src/lib/db.js';
import { redis } from '../src/lib/redis.js';
import { reconcile } from '../src/modules/dispatch/queue.js';
import { markActive, resetActivityThrottle } from '../src/lib/activity.js';

// The free Postgres plan bills compute only while the database is awake, and it sleeps after
// 5 idle minutes. These tests make sure nothing periodic keeps it awake when no one is using the app.
let app: FastifyInstance;
beforeAll(async () => {
  app = await setupApp();
});
afterAll(() => teardown(app));

describe('letting the database sleep when idle', () => {
  it('/health answers without touching Postgres', async () => {
    const spy = vi.spyOn(pool, 'query');
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.json()).toMatchObject({ ok: true, redis: true });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('/health/deep does check Postgres', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/deep' });
    expect(res.json()).toMatchObject({ ok: true, db: true, redis: true });
  });

  it('the reconciler skips Postgres while the system is idle', async () => {
    await redis.del('activity:dispatch', 'lock:dispatch-reconcile');
    const spy = vi.spyOn(pool, 'query');
    await reconcile();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('the reconciler runs once there is activity', async () => {
    await redis.del('lock:dispatch-reconcile');
    resetActivityThrottle();
    await markActive();
    const spy = vi.spyOn(pool, 'query');
    await reconcile();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
