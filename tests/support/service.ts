import { generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { importPKCS8, importSPKI, type CryptoKey } from 'jose';
import {
  errorHandler,
  FaultInjector,
  OutboxRelay,
  signToken,
  type Principal,
  type ServiceContext,
  type ServiceParts,
} from '@skillpass/shared';
import { createTestBus, createTestDatabase, deleteNamespace, testLog } from './infra.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
export const testKeys = {
  privatePem,
  publicPem,
  private: importPKCS8(privatePem, 'RS256') as Promise<CryptoKey>,
  public: importSPKI(publicPem, 'RS256') as Promise<CryptoKey>,
};

export const tokenFor = async (p: Principal, ttl = 3600) => signToken(await testKeys.private, p, ttl);

export interface TestService<T> {
  ctx: ServiceContext;
  parts: ServiceParts & T;
  url: string;
  call(method: string, path: string, opts?: { token?: string; body?: unknown; text?: string; headers?: Record<string, string> }): // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper: responses are asserted structurally
    Promise<{ status: number; body: any }>;
  stop(): Promise<void>;
  drop(): Promise<void>;
}

/**
 * Boots a service in-process against real Postgres (fresh database with real migrations) and real
 * NATS (isolated namespace). Shares the bus when several services are composed in one test.
 */
export async function startTestService<T>(
  name: string,
  migrationsFolder: string,
  build: (ctx: ServiceContext) => Promise<ServiceParts & T>,
  shared: { bus?: Awaited<ReturnType<typeof createTestBus>>; startBackground?: boolean } = {},
): Promise<TestService<T>> {
  const database = await createTestDatabase(name, migrationsFolder);
  const bus = shared.bus ?? (await createTestBus());
  const faults = new FaultInjector();
  const relay = new OutboxRelay({ database, bus, log: testLog, faults, intervalMs: 50 });
  const ctx: ServiceContext = { name, log: testLog, database, bus, relay, faults, publicKey: await testKeys.public };
  const parts = await build(ctx);
  parts.app.use(errorHandler(testLog));
  const server: Server = await new Promise((resolve) => {
    const s = parts.app.listen(0, () => resolve(s));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  if (shared.startBackground !== false) {
    relay.start();
    await parts.start?.();
  }
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await new Promise((r) => server.close(r));
    server.closeAllConnections?.();
    await parts.stop?.();
    await relay.stop();
  };
  return {
    ctx,
    parts,
    url,
    async call(method, path, opts = {}) {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      let body: string | undefined;
      if (opts.text !== undefined) {
        headers['content-type'] ??= 'text/csv';
        body = opts.text;
      } else if (opts.body !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(opts.body);
      }
      const res = await fetch(url + path, { method, headers, body });
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* not json */
      }
      return { status: res.status, body: parsed };
    },
    stop,
    async drop() {
      await stop();
      if (!shared.bus) {
        await deleteNamespace(bus);
        await bus.close();
      }
      await database.drop();
    },
  };
}
