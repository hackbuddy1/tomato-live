import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { seedAdmin, seedDemoUsers } from './modules/auth/routes.js';
import { startOfflineSweeper } from './modules/riders/locationStore.js';
import { startDispatch } from './modules/dispatch/queue.js';
import { startTracking } from './modules/tracking/hub.js';
import { redis } from './lib/redis.js';
import { pool } from './lib/db.js';

// One deployable: the HTTP API, the offline sweeper and the dispatch worker run in this process.
async function main() {
  console.log('starting: running migrations');
  await migrate();
  await seedAdmin();
  await seedDemoUsers();
  console.log('starting: database ready');
  const app = await buildApp();
  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`starting: listening on port ${config.port}`);

  const stopSweeper = startOfflineSweeper();
  const stopDispatch = startDispatch();
  console.log('starting: dispatch worker running');
  const stopTracking = startTracking();
  console.log('starting: live tracking hub running');

  const shutdown = async () => {
    stopSweeper();
    await stopDispatch();
    await stopTracking();
    await app.close();
    await Promise.allSettled([redis.quit(), pool.end()]);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
