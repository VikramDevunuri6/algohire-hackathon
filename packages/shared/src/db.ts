import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Logger } from './logger.js';

// Postgres BIGINT (int8) as JS number. Our bigints (journal positions, counters) stay far below 2^53.
pg.types.setTypeParser(20, (v) => Number(v));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Db = NodePgDatabase<Record<string, any>>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;

export interface Database {
  pool: pg.Pool;
  db: Db;
  close(): Promise<void>;
}

export function createDatabase(url: string, opts: { max?: number; name?: string } = {}): Database {
  const pool = new pg.Pool({
    connectionString: url,
    max: opts.max ?? 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    application_name: opts.name,
  });
  // An idle client erroring (e.g. Postgres restarted) must not crash the process.
  pool.on('error', () => undefined);
  const db = drizzle(pool) as Db;
  return { pool, db, close: () => pool.end() };
}

/** Runs drizzle migrations with the (privileged) owner credentials, then closes that pool. */
export async function runMigrations(ownerUrl: string, migrationsFolder: string, log?: Logger) {
  const { db, close } = createDatabase(ownerUrl, { max: 1, name: 'migrator' });
  try {
    // Several replicas may start at once; a session advisory lock makes migration single-flight.
    await db.execute('SELECT pg_advisory_lock(727001)');
    await migrate(db, { migrationsFolder });
    await db.execute('SELECT pg_advisory_unlock(727001)');
    log?.info({ migrationsFolder }, 'migrations applied');
  } finally {
    await close();
  }
}

/** Retries `fn` when Postgres reports a serialization failure or deadlock. */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const code = (err as { code?: string; cause?: { code?: string } }).code ?? (err as { cause?: { code?: string } }).cause?.code;
      if (i >= attempts || (code !== '40001' && code !== '40P01')) throw err;
      await new Promise((r) => setTimeout(r, 10 * 2 ** i + Math.random() * 20));
    }
  }
}

/** Postgres error code of a (possibly wrapped) driver error. */
export function pgErrorCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
}

export function pgConstraint(err: unknown): string | undefined {
  const e = err as { constraint?: string; cause?: { constraint?: string } };
  return e?.constraint ?? e?.cause?.constraint;
}
