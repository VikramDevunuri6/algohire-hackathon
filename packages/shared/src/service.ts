import type { Express } from 'express';
import type { Server } from 'node:http';
import { type CryptoKey } from 'jose';
import { loadPublicKey } from './auth.js';
import { createDatabase, runMigrations, type Database } from './db.js';
import { env, envInt } from './env.js';
import { FaultInjector } from './faults.js';
import { errorHandler, mountReadiness, type HealthCheck } from './http.js';
import { createLogger, type Logger } from './logger.js';
import { Bus } from './messaging/bus.js';
import { OutboxRelay } from './messaging/outbox.js';

export interface ServiceContext {
  name: string;
  log: Logger;
  database: Database;
  bus: Bus;
  relay: OutboxRelay;
  faults: FaultInjector;
  publicKey: CryptoKey;
}

export interface ServiceParts {
  app: Express;
  /** Background loops (consumers, workers, sweepers). Called after the HTTP server is listening. */
  start?: () => void | Promise<void>;
  stop?: () => Promise<void>;
  readiness?: HealthCheck[];
}

/**
 * Standard process lifecycle for every service:
 * migrate (owner role) → connect (app role) → streams → build → listen → background loops,
 * and a graceful shutdown on SIGTERM that stops taking work before closing connections.
 */
export async function runService(name: string, migrationsFolder: string, build: (ctx: ServiceContext) => Promise<ServiceParts>) {
  const log = createLogger(name);
  try {
    await runMigrations(env('DATABASE_OWNER_URL'), migrationsFolder, log);
    const database = createDatabase(env('DATABASE_URL'), { max: envInt('DB_POOL_MAX', 10), name });
    const bus = await Bus.connect(env('NATS_URL'), name, log);
    await bus.ensureStreams();
    const faults = new FaultInjector();
    const relay = new OutboxRelay({ database, bus, log, faults });
    const publicKey = await loadPublicKey();
    const ctx: ServiceContext = { name, log, database, bus, relay, faults, publicKey };
    const parts = await build(ctx);
    mountReadiness(parts.app, [
      { name: 'postgres', check: async () => (await database.pool.query('SELECT 1')).rowCount === 1 },
      { name: 'nats', check: async () => !bus.nc.isClosed(), critical: false },
      ...(parts.readiness ?? []),
    ]);
    parts.app.use(errorHandler(log));
    const port = envInt('PORT', 3000);
    const server: Server = parts.app.listen(port, () => log.info({ port }, `${name} listening`));
    relay.start();
    await parts.start?.();

    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      log.info({ signal }, 'shutting down');
      server.close();
      await parts.stop?.().catch((err) => log.error({ err: String(err) }, 'stop failed'));
      await relay.stop();
      await bus.close();
      await database.close();
      process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));
  } catch (err) {
    log.fatal({ err: err instanceof Error ? { message: err.message, stack: err.stack } : String(err) }, 'failed to start');
    process.exit(1);
  }
}
