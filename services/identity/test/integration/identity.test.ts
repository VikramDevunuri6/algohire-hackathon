import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleOnce, makeEvent } from '@skillpass/shared';
import { buildIdentity } from '../../src/app.js';
import type { IdentityService } from '../../src/identity.js';
import { startTestService, testKeys } from '../../../../tests/support/service.js';

const MIGRATIONS = join(import.meta.dirname, '../../drizzle');

async function start(demoMode: boolean) {
  const sent: { phone: string; text: string }[] = [];
  const svc = await startTestService('identity', MIGRATIONS, async (ctx) =>
    buildIdentity(ctx, { signingKey: await testKeys.private, otp: { send: async (phone, text) => void sent.push({ phone, text }) }, otpSecret: 'otp-secret', demoMode }),
  );
  const e = makeEvent('intake', { type: 'candidate.upserted', aggregateType: 'candidate', aggregateId: 'c', aggregateVersion: 1, kind: 'snapshot', actor: { system: 't' }, payload: { candidateId: '11111111-1111-4111-8111-111111111111', name: 'Asha Kumari', phone: '+919900000001', dateOfBirth: '2000-01-15', version: 1 } });
  await handleOnce(svc.ctx.database.db, 'identity', e, (tx) => (svc.parts as unknown as { service: IdentityService }).service.onCandidateUpserted(tx, e as never));
  return { svc, sent };
}

describe('candidate OTP login (real Postgres)', () => {
  let off: Awaited<ReturnType<typeof start>>;
  let on: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    off = await start(false);
    on = await start(true);
  });
  afterAll(async () => {
    await off.svc.drop();
    await on.svc.drop();
  });

  it('production mode: the code only goes by SMS, never in the response; no candidate list; unknown candidates look identical', async () => {
    const r = await off.svc.call('POST', '/auth/candidate/otp', { body: { phone: '+919900000001', dateOfBirth: '2000-01-15' } });
    expect(r.status).toBe(202);
    expect(r.body.demoCode).toBeUndefined();
    const code = /(\d{6})/.exec(off.sent.at(-1)!.text)![1]!;
    const unknown = await off.svc.call('POST', '/auth/candidate/otp', { body: { phone: '+919811111111', dateOfBirth: '2000-01-15' } });
    expect(Object.keys(unknown.body).sort()).toEqual(Object.keys(r.body).sort()); // no enumeration
    expect((await off.svc.call('GET', '/auth/demo-candidates')).status).toBe(404);
    expect((await off.svc.call('POST', '/auth/candidate/verify', { body: { challengeId: r.body.challengeId, code: '000000' === code ? '111111' : '000000' } })).status).toBe(401);
    const ok = await off.svc.call('POST', '/auth/candidate/verify', { body: { challengeId: r.body.challengeId, code } });
    expect(ok.body.user).toMatchObject({ role: 'CANDIDATE', candidateId: '11111111-1111-4111-8111-111111111111' });
    // Single use.
    expect((await off.svc.call('POST', '/auth/candidate/verify', { body: { challengeId: r.body.challengeId, code } })).status).toBe(401);
  });

  it('DEMO_MODE: candidate picker and on-screen code (still a real, single-use OTP)', async () => {
    expect((await on.svc.call('GET', '/auth/demo-candidates')).body).toEqual([{ name: 'Asha Kumari', phone: '+919900000001', dateOfBirth: '2000-01-15' }]);
    const r = await on.svc.call('POST', '/auth/candidate/otp', { body: { phone: '+919900000001', dateOfBirth: '2000-01-15' } });
    expect(r.body.demoCode).toMatch(/^\d{6}$/);
    expect((await on.svc.call('POST', '/auth/candidate/verify', { body: { challengeId: r.body.challengeId, code: r.body.demoCode } })).status).toBe(200);
    expect((await on.svc.call('POST', '/auth/candidate/verify', { body: { challengeId: r.body.challengeId, code: r.body.demoCode } })).status).toBe(401);
  });
});
