import { join } from 'node:path';
import { env, loadPrivateKey, runService } from '@skillpass/shared';
import { buildIdentity } from './app.js';
import { HttpSmsOtpSender } from './otp-sender.js';
import { seedDemoUsers } from './seed.js';

await runService('identity', join(import.meta.dirname, '../drizzle'), async (ctx) =>
  buildIdentity(ctx, {
    signingKey: await loadPrivateKey(),
    otp: new HttpSmsOtpSender(env('SMS_PROVIDER_URL')),
    otpSecret: env('OTP_SECRET'),
    demoMode: process.env.DEMO_MODE === 'true',
    seed: process.env.SEED_DEMO === 'true' ? (svc) => seedDemoUsers(svc, env('DEMO_PASSWORD')) : undefined,
  }),
);
