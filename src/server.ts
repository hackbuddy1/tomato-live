import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { seedAdmin } from './modules/auth/routes.js';

// One deployable: the HTTP API, and (from Day 3) the dispatch worker, start in this process.
async function main() {
  console.log('starting: running migrations');
  await migrate();
  await seedAdmin();
  console.log('starting: database ready');
  const app = await buildApp();
  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`starting: listening on port ${config.port}`);

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
