import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { seedAdmin } from './modules/auth/routes.js';

// One deployable: the HTTP API, and (from Day 3) the dispatch worker, start in this process.
async function main() {
  await migrate();
  await seedAdmin();
  const app = await buildApp();
  await app.listen({ port: config.port, host: '0.0.0.0' });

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
