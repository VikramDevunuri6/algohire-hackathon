import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { Bus, createDatabase, createLogger, runMigrations, type Database } from '@skillpass/shared';

/** Admin connection to the compose Postgres (`pnpm infra:up`). */
export const ADMIN_URL = process.env.TEST_PG_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
export const NATS_URL = process.env.TEST_NATS_URL ?? 'nats://localhost:4222';
export const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379';

export const testLog = createLogger('test');
testLog.level = process.env.TEST_LOG_LEVEL ?? 'silent';

export const uniq = (prefix: string) => `${prefix}_${randomBytes(4).toString('hex')}`;

function urlFor(db: string) {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${db}`;
  return u.toString();
}

/**
 * Creates a brand-new database, applies the service's real migrations and returns a pool on it.
 * Tests run against real PostgreSQL semantics (locks, constraints, SKIP LOCKED), never mocks.
 */
export async function createTestDatabase(service: string, migrationsFolder: string, max = 20): Promise<Database & { url: string; drop(): Promise<void> }> {
  const name = uniq(`t_${service}`);
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = urlFor(name);
  await runMigrations(url, migrationsFolder);
  const database = createDatabase(url, { max });
  return {
    ...database,
    url,
    async drop() {
      await database.close().catch(() => undefined);
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

/** A Bus in its own namespace (`t_xxxx`) so tests never see each other's streams. */
export async function createTestBus(ns = uniq('t')): Promise<Bus> {
  const bus = await Bus.connect(NATS_URL, ns, testLog, ns);
  await bus.ensureStreams();
  return bus;
}

export async function deleteNamespace(bus: Bus) {
  const jsm = await bus.nc.jetstreamManager();
  for await (const s of jsm.streams.list()) {
    if (s.config.name.startsWith(`${bus.ns}_`)) await jsm.streams.delete(s.config.name).catch(() => undefined);
  }
}

export async function waitFor<T>(fn: () => Promise<T | undefined | false | null>, { timeout = 15_000, interval = 50 } = {}): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`waitFor timed out${last ? `: ${String(last)}` : ''}`);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
