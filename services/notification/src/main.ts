import { hostname } from 'node:os';
import { join } from 'node:path';
import { env, envInt, runService } from '@skillpass/shared';
import { buildNotification } from './app.js';
import { DEFAULT_NOTIFY_CONFIG } from './dispatcher.js';
import { HttpProvider } from './provider-client.js';

const timeout = envInt('PROVIDER_TIMEOUT_MS', 3_000);
await runService('notification', join(import.meta.dirname, '../drizzle'), async (ctx) =>
  buildNotification(ctx, {
    providers: {
      whatsapp: new HttpProvider(env('WHATSAPP_PROVIDER_URL'), 'whatsapp', timeout),
      sms: new HttpProvider(env('SMS_PROVIDER_URL'), 'sms', timeout),
    },
    config: {
      ...DEFAULT_NOTIFY_CONFIG,
      ttlSec: { whatsapp: envInt('WHATSAPP_TTL_SEC', 120), sms: envInt('SMS_TTL_SEC', 600) },
      receiptGraceMs: envInt('RECEIPT_GRACE_MS', 10_000),
      reconcileDelayMs: envInt('RECONCILE_DELAY_MS', 3_000),
      backoffBaseMs: envInt('BACKOFF_BASE_MS', 2_000),
      sendTimeoutMs: timeout,
      publicBaseUrl: env('PUBLIC_BASE_URL', 'http://localhost:8080'),
      callbackBaseUrl: env('CALLBACK_BASE_URL', 'http://notification:3000'),
      callbackToken: env('CALLBACK_TOKEN'),
    },
    workerId: `${hostname()}-${process.pid}`,
  }),
);
