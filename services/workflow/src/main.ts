import { join } from 'node:path';
import { envInt, runService } from '@skillpass/shared';
import { buildWorkflow } from './app.js';

const minutes = (name: string, fallback: number) => envInt(name, fallback) * 60_000;

await runService('workflow', join(import.meta.dirname, '../drizzle'), (ctx) =>
  buildWorkflow(ctx, {
    config: {
      districtQuorum: envInt('DISTRICT_QUORUM', 2),
      qualityThreshold: envInt('QUALITY_THRESHOLD', 50),
      slaMs: {
        DISTRICT_REVIEW: minutes('SLA_DISTRICT_MINUTES', 48 * 60),
        QUALITY_REVIEW: minutes('SLA_QUALITY_MINUTES', 48 * 60),
        STATE_REVIEW: minutes('SLA_STATE_MINUTES', 24 * 60),
      },
      maxReassignments: envInt('SLA_MAX_REASSIGNMENTS', 2),
    },
    sweepIntervalMs: envInt('SLA_SWEEP_MS', 30_000),
  }),
);
