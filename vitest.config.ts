import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/tomato_test',
      ENABLE_EVAL_HOOKS: 'true',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15',
    },
    fileParallelism: false,
    testTimeout: 20000,
  },
});
