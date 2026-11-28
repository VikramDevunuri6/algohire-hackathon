import { join } from 'node:path';
import { env, runService } from '@skillpass/shared';
import { buildIntake } from './app.js';

await runService('intake', join(import.meta.dirname, '../drizzle'), (ctx) => buildIntake(ctx, { pepper: env('IDENTITY_PEPPER') }));
