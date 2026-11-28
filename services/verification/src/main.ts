import { join } from 'node:path';
import { createRedis, env, envInt, runService } from '@skillpass/shared';
import { buildVerification } from './app.js';
import { HttpJournalSource } from './projector.js';

await runService('verification', join(import.meta.dirname, '../drizzle'), (ctx) =>
  buildVerification(ctx, {
    journal: new HttpJournalSource(env('CERTIFICATE_URL'), env('INTERNAL_TOKEN')),
    redis: createRedis(env('REDIS_URL')),
    internalToken: env('INTERNAL_TOKEN'),
    role: (process.env.VERIFY_ROLE as 'public' | 'partner' | 'all' | undefined) ?? 'all',
    freshnessBudgetMs: envInt('VERIFY_FRESHNESS_MS', 30_000),
    pollMs: envInt('VERIFY_POLL_MS', 1_000),
    replicasHint: envInt('VERIFY_REPLICAS_HINT', 2),
  }),
);
