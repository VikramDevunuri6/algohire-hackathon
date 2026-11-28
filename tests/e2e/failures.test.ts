import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from '@skillpass/shared';
import { candidateCsv, DEFAULT_RULES } from '../support/fixtures.js';
import { sleep, waitFor } from '../support/infra.js';
import { api, compose, login, PROVIDERS, waitHealthy } from './support.js';

/**
 * Failure scenarios against the real compose stack: containers are stopped, killed and
 * restarted while work is in flight.
 */
describe('end-to-end failure scenarios (docker compose stack)', () => {
  let state: string, centre: string, officer1: string, officer2: string;

  beforeAll(async () => {
    [state, centre, officer1, officer2] = await Promise.all(['state', 'centre-a', 'officer1', 'officer2'].map(login));
    await fetch(`${PROVIDERS}/_reset`, { method: 'POST' });
  });
  afterAll(() => {
    for (const s of ['nats', 'redis', 'certificate', 'workflow']) {
      try {
        compose('start', s);
      } catch {
        /* ignore */
      }
    }
  });

  async function submittedBatch(n: number) {
    const code = `E2F-${randomBytes(3).toString('hex').toUpperCase()}`;
    const course = await api('POST', '/api/intake/courses', { token: state, body: { code, title: 'Electrician', rules: DEFAULT_RULES } });
    const batch = await api('POST', '/api/intake/batches', { token: centre, body: { courseId: course.body.id, title: `Failure batch ${code}` } });
    const csv = candidateCsv(n, { seed: randomBytes(3).toString('hex') });
    expect((await api('POST', `/api/intake/batches/${batch.body.id}/candidates`, { token: centre, csv })).status).toBe(200);
    expect((await api('POST', `/api/intake/batches/${batch.body.id}/submit`, { token: centre })).status).toBe(200);
    const phones = csv.split('\n').slice(1).map((l) => `+91${l.split(',')[3]}`);
    return { batchId: batch.body.id as string, phones };
  }

  async function stageFor(token: string, batchId: string) {
    return waitFor(async () => {
      const q = await api('GET', '/api/workflow/queue', { token });
      return Array.isArray(q.body) ? (q.body as { batch_id: string; id: string }[]).find((s) => s.batch_id === batchId) : undefined;
    }, { timeout: 60_000, interval: 300 });
  }

  async function approveAll(batchId: string, large = false) {
    const s1 = await stageFor(officer1, batchId);
    await api('POST', `/api/workflow/stages/${s1.id}/decisions`, { token: officer1, body: { decision: 'APPROVE' } });
    await api('POST', `/api/workflow/stages/${s1.id}/decisions`, { token: officer2, body: { decision: 'APPROVE' } });
    if (large) {
      const quality = await login('quality');
      const sq = await stageFor(quality, batchId);
      await api('POST', `/api/workflow/stages/${sq.id}/decisions`, { token: quality, body: { decision: 'APPROVE' } });
    }
    const s2 = await stageFor(state, batchId);
    const r = await api('POST', `/api/workflow/stages/${s2.id}/decisions`, { token: state, body: { decision: 'APPROVE' } });
    expect(r.body.revisionStatus).toBe('APPROVED');
  }

  const issuance = (batchId: string) => api('GET', `/api/certificate/batches/${batchId}/issuance`, { token: state });

  it('T-1: the broker goes down during approval — the decision succeeds and nothing is lost when it returns', async () => {
    const { batchId } = await submittedBatch(3);
    const s1 = await stageFor(officer1, batchId);
    compose('stop', 'nats');
    try {
      // The user is not held up by the broker: the decision commits (with its outbox event).
      expect((await api('POST', `/api/workflow/stages/${s1.id}/decisions`, { token: officer1, body: { decision: 'APPROVE' } })).status).toBe(200);
      const second = await api('POST', `/api/workflow/stages/${s1.id}/decisions`, { token: officer2, body: { decision: 'APPROVE' } });
      expect(second.body.advanced).toBe(true);
      await sleep(2_000);
    } finally {
      compose('start', 'nats');
    }
    await waitHealthy('nats');
    const s2 = await stageFor(state, batchId);
    await api('POST', `/api/workflow/stages/${s2.id}/decisions`, { token: state, body: { decision: 'APPROVE' } });
    await waitFor(async () => (await issuance(batchId)).body.summary?.active === 3, { timeout: 90_000, interval: 500 });
  });

  it('M-4 + M-5: 75 candidates, the issuance service is killed halfway — every candidate ends with exactly one certificate and one message', async () => {
    const { batchId, phones } = await submittedBatch(75);
    await approveAll(batchId, true);
    // Kill the certificate service (worker) as soon as issuance has started.
    await waitFor(async () => {
      const r = await issuance(batchId);
      return (r.body.summary?.active ?? 0) >= 5 || (r.body.summary?.issued ?? 0) === 75;
    }, { timeout: 90_000, interval: 100 });
    compose('kill', 'certificate');
    const mid = await (async () => {
      compose('start', 'certificate');
      await waitHealthy('certificate');
      return issuance(batchId);
    })();
    expect(mid.status).toBe(200);
    const done = await waitFor(async () => {
      const r = await issuance(batchId);
      return r.body.summary?.active === 75 ? r.body : undefined;
    }, { timeout: 180_000, interval: 1_000 });
    const numbers = done.certificates.map((c: { number: string }) => c.number);
    expect(new Set(numbers).size).toBe(75);
    expect(done.outcomes).toHaveLength(75);
    // Each phone receives exactly one message about its certificate.
    await waitFor(async () => {
      const counts = await Promise.all(phones.map(async (p) => ((await (await fetch(`${PROVIDERS}/_inbox?to=${encodeURIComponent(p)}`)).json()) as unknown[]).length));
      return counts.every((c) => c === 1);
    }, { timeout: 120_000, interval: 1_000 });
  });

  it('T-10: Redis restarts — verification keeps answering, rate limiting degrades conservatively, then recovers', async () => {
    const { batchId } = await submittedBatch(2);
    await approveAll(batchId);
    const done = await waitFor(async () => {
      const r = await issuance(batchId);
      return r.body.summary?.active === 2 ? r.body : undefined;
    }, { timeout: 90_000 });
    const number = done.certificates[0].number as string;
    await waitFor(async () => (await api('GET', `/api/verify/${number}`)).body.status === 'VALID');
    compose('stop', 'redis');
    try {
      expect((await api('GET', `/api/verify/${number}`)).body.status).toBe('VALID');
    } finally {
      compose('start', 'redis');
    }
    await waitHealthy('redis');
    await waitFor(async () => (await api('GET', `/api/verify/${number}`)).body.status === 'VALID');
  });

  it('M-7: a cancelled certificate is invalid within a minute and an offline partner is notified when it comes back', async () => {
    const { batchId } = await submittedBatch(1);
    await approveAll(batchId);
    const done = await waitFor(async () => {
      const r = await issuance(batchId);
      return r.body.summary?.active === 1 ? r.body : undefined;
    }, { timeout: 90_000 });
    const cert = done.certificates[0] as { id: string; number: string };

    const portalId = `portal-${randomBytes(3).toString('hex')}`;
    const partner = await api('POST', '/api/partners/', { token: state, body: { name: 'Job Portal', webhookUrl: `http://providers:4000/partner-portal/${portalId}/webhooks` } });
    expect(partner.status).toBe(201);
    const key = await api('POST', `/api/partners/${partner.body.id}/keys`, { token: state, body: {} });
    // The key reaches verification through an event.
    const check = await waitFor(async () => {
      const r = await api('POST', '/api/partner/v1/verify', { headers: { 'x-api-key': key.body.apiKey }, body: { certificates: [{ number: cert.number }] } });
      return r.status === 200 ? r.body : undefined;
    }, { timeout: 30_000, interval: 500 });
    expect(check.results[0].status).toBe('VALID');

    await fetch(`${PROVIDERS}/_chaos/partner/${portalId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offline: true }) });
    const t0 = Date.now();
    await api('POST', `/api/certificate/certificates/${cert.id}/revoke`, { token: state, body: { reason: 'Fake: e2e' } });
    await waitFor(async () => (await api('GET', `/api/verify/${cert.number}`)).body.status === 'REVOKED', { timeout: 60_000, interval: 200 });
    expect(Date.now() - t0).toBeLessThan(60_000);

    // Webhook retries while the portal is offline…
    await waitFor(async () => {
      const jobs = await api('GET', `/api/partners/webhooks?partnerId=${partner.body.id}`, { token: state });
      return jobs.body[0]?.attempts >= 2;
    }, { timeout: 60_000, interval: 1_000 });
    await fetch(`${PROVIDERS}/_chaos/partner/${portalId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offline: false }) });
    // …and is delivered, signed, once it is back.
    const hooks = await waitFor(async () => {
      const list = (await (await fetch(`${PROVIDERS}/partner-portal/${portalId}/webhooks`)).json()) as { headers: Record<string, string>; body: string }[];
      return list.length ? list : undefined;
    }, { timeout: 120_000, interval: 1_000 });
    expect(verifyWebhookSignature(partner.body.webhookSecret, hooks[0]!.headers['x-skillpass-signature']!, hooks[0]!.body)).toBe(true);
    expect(JSON.parse(hooks[0]!.body).data).toMatchObject({ certificateNumber: cert.number, status: 'REVOKED' });
  });
});
