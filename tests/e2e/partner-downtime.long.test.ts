import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from '@skillpass/shared';
import { candidateCsv, DEFAULT_RULES } from '../support/fixtures.js';
import { sleep, waitFor } from '../support/infra.js';
import { api, log, login, PROVIDERS } from './support.js';

const DOWNTIME_MS = Number(process.env.PARTNER_DOWNTIME_MS ?? 60 * 60_000);

/**
 * Moment 7 at full length (opt-in: E2E_LONG=1). A partner portal is offline for one real hour
 * (wall clock; no simulated time). It must receive the signed cancellation webhook when it
 * comes back, exactly once.
 */
describe.skipIf(!process.env.E2E_LONG)('M-7 long: partner portal offline for an hour', () => {
  it(`delivers the signed webhook after ${DOWNTIME_MS / 60_000} minutes of partner downtime`, async () => {
    const [state, centre, officer1, officer2] = (await Promise.all(['state', 'centre-a', 'officer1', 'officer2'].map(login))) as [string, string, string, string];
    const code = `HOOK-${randomBytes(3).toString('hex').toUpperCase()}`;
    const course = await api('POST', '/api/intake/courses', { token: state, body: { code, title: 'Webhook course', rules: DEFAULT_RULES } });
    const b = await api('POST', '/api/intake/batches', { token: centre, body: { courseId: course.body.id, title: code } });
    await api('POST', `/api/intake/batches/${b.body.id}/candidates`, { token: centre, csv: candidateCsv(1, { seed: randomBytes(4).toString('hex') }) });
    await api('POST', `/api/intake/batches/${b.body.id}/submit`, { token: centre });
    for (const [token, two] of [[officer1, officer2], [state, null]] as const) {
      const stage = await waitFor(async () => ((await api('GET', '/api/workflow/queue', { token })).body as { batch_id: string; id: string }[]).find((s) => s.batch_id === b.body.id), { timeout: 60_000 });
      await api('POST', `/api/workflow/stages/${stage.id}/decisions`, { token, body: { decision: 'APPROVE' } });
      if (two) await api('POST', `/api/workflow/stages/${stage.id}/decisions`, { token: two, body: { decision: 'APPROVE' } });
    }
    const cert = (await waitFor(async () => {
      const r = await api('GET', `/api/certificate/batches/${b.body.id}/issuance`, { token: state });
      return r.body.summary?.active === 1 ? r.body.certificates[0] : undefined;
    }, { timeout: 120_000 })) as { id: string; number: string };

    const portalId = `hour-${randomBytes(3).toString('hex')}`;
    const partner = await api('POST', '/api/partners/', { token: state, body: { name: 'Hour-down portal', webhookUrl: `http://providers:4000/partner-portal/${portalId}/webhooks` } });
    const key = (await api('POST', `/api/partners/${partner.body.id}/keys`, { token: state, body: {} })).body.apiKey as string;
    const check = await waitFor(async () => {
      const r = await api('POST', '/api/partner/v1/verify', { headers: { 'x-api-key': key }, body: { certificates: [{ number: cert.number }] } });
      return r.status === 200 ? r.body : undefined;
    }, { timeout: 30_000 });
    expect(check.results[0].status).toBe('VALID');

    const offline = (v: boolean) => fetch(`${PROVIDERS}/_chaos/partner/${portalId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offline: v }) });
    await offline(true);
    const downAt = Date.now();
    await api('POST', `/api/certificate/certificates/${cert.id}/revoke`, { token: state, body: { reason: 'hour-long downtime test' } });
    log('portal offline, certificate revoked', { portalId, number: cert.number });

    const received = async () => (await (await fetch(`${PROVIDERS}/partner-portal/${portalId}/webhooks`)).json()) as { headers: Record<string, string>; body: string }[];
    while (Date.now() - downAt < DOWNTIME_MS) {
      await sleep(Math.min(5 * 60_000, DOWNTIME_MS - (Date.now() - downAt)));
      const jobs = await api('GET', `/api/partners/webhooks?partnerId=${partner.body.id}`, { token: state });
      log('still offline', { minutes: Math.round((Date.now() - downAt) / 60_000), attempts: jobs.body[0]?.attempts, status: jobs.body[0]?.status });
      expect(jobs.body[0]?.status).toBe('PENDING');
      expect(await received()).toHaveLength(0);
    }

    await offline(false);
    const upAt = Date.now();
    const hooks = await waitFor(async () => {
      const list = await received();
      return list.length ? list : undefined;
    }, { timeout: 5 * 60_000, interval: 2_000 });
    const job = (await api('GET', `/api/partners/webhooks?partnerId=${partner.body.id}`, { token: state })).body[0];
    log('delivered after downtime', { downtimeMinutes: Math.round((upAt - downAt) / 60_000), secondsToDeliverAfterRecovery: Math.round((Date.now() - upAt) / 1000), attempts: job.attempts, status: job.status });
    expect(hooks).toHaveLength(1);
    expect(verifyWebhookSignature(partner.body.webhookSecret, hooks[0]!.headers['x-skillpass-signature']!, hooks[0]!.body)).toBe(true);
    expect(JSON.parse(hooks[0]!.body)).toMatchObject({ type: 'certificate.revoked', data: { certificateNumber: cert.number, status: 'REVOKED' } });
    expect(job.status).toBe('DELIVERED');
  });
});
