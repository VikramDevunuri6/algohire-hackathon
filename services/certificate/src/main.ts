import { hostname } from 'node:os';
import { join } from 'node:path';
import { env, envInt, runService } from '@skillpass/shared';
import { buildCertificate } from './app.js';
import { S3ObjectStore } from './storage.js';

await runService('certificate', join(import.meta.dirname, '../drizzle'), async (ctx) => {
  const store = new S3ObjectStore(env('S3_BUCKET', 'skillpass-certificates'), {
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION,
    accessKeyId: env('S3_ACCESS_KEY'),
    secretAccessKey: env('S3_SECRET_KEY'),
  });
  await store.ensureBucket();
  return buildCertificate(ctx, {
    store,
    downloadSecret: env('DOWNLOAD_SECRET'),
    internalToken: env('INTERNAL_TOKEN'),
    verifyBaseUrl: env('PUBLIC_BASE_URL', 'http://localhost:8080'),
    workerId: `${hostname()}-${process.pid}`,
    leaseMs: envInt('ISSUANCE_LEASE_MS', 60_000),
    testDelayMs: envInt('ISSUANCE_TEST_DELAY_MS', 0),
  });
});
