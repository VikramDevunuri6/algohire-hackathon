import { join } from 'node:path';
import { env, envInt, runService } from '@skillpass/shared';
import { buildPartner } from './app.js';

await runService('partner', join(import.meta.dirname, '../drizzle'), async (ctx) =>
  buildPartner(ctx, {
    config: {
      encryptionKey: Buffer.from(env('SECRET_ENCRYPTION_KEY'), 'base64'),
      allowedHosts: (process.env.WEBHOOK_ALLOWED_HOSTS ?? '').split(',').filter(Boolean),
      allowInsecureHttp: process.env.WEBHOOK_ALLOW_HTTP === 'true',
      defaultRatePerSec: envInt('PARTNER_DEFAULT_RATE', 50),
      defaultBurst: envInt('PARTNER_DEFAULT_BURST', 5_000),
      retryForMs: envInt('WEBHOOK_RETRY_HOURS', 72) * 3600_000,
      baseBackoffMs: envInt('WEBHOOK_BASE_BACKOFF_MS', 1_000),
      maxBackoffMs: envInt('WEBHOOK_MAX_BACKOFF_MS', 3600_000),
      requestTimeoutMs: 5_000,
    },
  }),
);
