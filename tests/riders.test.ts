import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { auth, createActors, setupApp, teardown } from './helpers.js';
import { findNearby, SEEN_KEY, sweepOffline } from '../src/modules/riders/locationStore.js';
import { redis } from '../src/lib/redis.js';

let app: FastifyInstance;
let actors: Awaited<ReturnType<typeof createActors>>;

beforeAll(async () => {
  app = await setupApp();
  actors = await createActors(app, 3, 1, 1);
});
afterAll(() => teardown(app));

const ping = (riderIdx: number, lat: number, lng: number, asRider = riderIdx) =>
  app.inject({
    method: 'POST',
    url: `/api/riders/${actors.riders[riderIdx].id}/location`,
    headers: auth(actors.riders[asRider].token),
    payload: { lat, lng },
  });

describe('rider locations', () => {
  it('stores a ping and returns 202', async () => {
    const res = await ping(0, 12.97, 77.59);
    expect(res.statusCode).toBe(202);
  });

  it('does not let a rider update someone else', async () => {
    const res = await ping(0, 12.97, 77.59, 1);
    expect(res.statusCode).toBe(403);
  });

  it('returns nearest riders first within the radius', async () => {
    await ping(0, 12.9700, 77.5900); // at the point
    await ping(1, 12.9800, 77.5900); // ~1.1 km north
    await ping(2, 13.2000, 77.5900); // ~25 km away, outside a 5 km radius
    const near = await findNearby(12.97, 77.59, 5);
    expect(near.map((r) => r.id)).toEqual([actors.riders[0].id, actors.riders[1].id]);
    expect(near[1].distance_km).toBeGreaterThan(1);
  });

  it('marks riders offline after 60 s of silence', async () => {
    await ping(0, 12.97, 77.59);
    // Pretend rider 0 last pinged 61 s ago.
    await redis.zadd(SEEN_KEY, Date.now() - 61_000, actors.riders[0].id);
    await redis.del('lock:offline-sweep');
    const offline = await sweepOffline();
    expect(offline).toContain(actors.riders[0].id);
    const near = await findNearby(12.97, 77.59, 5);
    expect(near.map((r) => r.id)).not.toContain(actors.riders[0].id);

    const admin = app.jwt.sign({ sub: actors.riders[0].id, role: 'rider' });
    const status = await app.inject({ method: 'GET', url: `/api/riders/${actors.riders[0].id}`, headers: auth(admin) });
    expect(status.json().status).toBe('OFFLINE');
  });

  it('brings a rider back online on the next ping', async () => {
    await ping(0, 12.97, 77.59);
    const near = await findNearby(12.97, 77.59, 5);
    expect(near.map((r) => r.id)).toContain(actors.riders[0].id);
  });
});
