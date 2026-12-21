import pg from 'pg';
import { config } from '../config.js';

// NUMERIC comes back as string by default; totals are small money values, so parse to number.
pg.types.setTypeParser(1700, (v) => Number(v));

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 20,
  // Fail fast with a clear error instead of hanging if the database is unreachable.
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 30_000,
});

export type Tx = pg.PoolClient;

// Runs fn inside BEGIN/COMMIT and rolls back on any thrown error.
export async function withTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
