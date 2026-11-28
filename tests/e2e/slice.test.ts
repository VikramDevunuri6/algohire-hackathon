import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { candidateCsv, DEFAULT_RULES } from '../support/fixtures.js';
import { waitFor } from '../support/infra.js';
import { api, compose, login, waitHealthy } from './support.js';

/**
 * The vertical slice, through the gateway, against the real compose stack:
 * centre uploads → submits → two officers approve concurrently → state approves →
 * certificates issued → publicly verifiable → revoked → invalid; then a service is stopped.
 */
describe('end-to-end: approval to verification (docker compose stack)', () => {
  let state: string, centre: string, officer1: string, officer2: string;
  let batchId: string;
  let numbers: { id: string; number: string }[] = [];

  beforeAll(async () => {
    [state, centre, officer1, officer2] = (await Promise.all(['state', 'centre-a', 'officer1', 'officer2'].map(login))) as [string, string, string, string];
  });

  afterAll(() => {
    // Leave the stack as we found it even if a failure test aborted midway.
    try {
      compose('start', 'workflow');
    } catch {
      /* ignore */
    }
  });

  it('a centre creates a batch, uploads candidates and submits it', async () => {
    const code = `E2E-${randomBytes(3).toString('hex').toUpperCase()}`;
    const course = await api('POST', '/api/intake/courses', { token: state, body: { code, title: 'Solar PV Installer', rules: DEFAULT_RULES } });
    expect(course.status).toBe(201);
    const batch = await api('POST', '/api/intake/batches', { token: centre, body: { courseId: course.body.id, title: 'E2E batch' } });
    batchId = batch.body.id;
    const up = await api('POST', `/api/intake/batches/${batchId}/candidates`, { token: centre, csv: candidateCsv(5, { seed: randomBytes(3).toString('hex'), fail: [4] }) });
    expect(up.status).toBe(200);
    const sub = await api('POST', `/api/intake/batches/${batchId}/submit`, { token: centre });
    expect(sub.body).toMatchObject({ qualified: 4, total: 5 });
  });

  it('two officers approve at the same moment and the state office gives final approval', async () => {
    const stage = await waitFor(async () => {
      const q = await api('GET', '/api/workflow/queue', { token: officer1 });
      return (q.body as { batch_id: string; id: string }[]).find((s) => s.batch_id === batchId);
    });
    const [a, b] = await Promise.all([
      api('POST', `/api/workflow/stages/${stage.id}/decisions`, { token: officer1, body: { decision: 'APPROVE' } }),
      api('POST', `/api/workflow/stages/${stage.id}/decisions`, { token: officer2, body: { decision: 'APPROVE' } }),
    ]);
    expect([a.body.advanced, b.body.advanced].filter(Boolean)).toHaveLength(1);
    const final = await waitFor(async () => {
      const q = await api('GET', '/api/workflow/queue', { token: state });
      return (q.body as { batch_id: string; id: string }[]).find((s) => s.batch_id === batchId);
    });
    const r = await api('POST', `/api/workflow/stages/${final.id}/decisions`, { token: state, body: { decision: 'APPROVE' } });
    expect(r.body.revisionStatus).toBe('APPROVED');
    // The centre sees the outcome through intake (event-driven status).
    await waitFor(async () => (await api('GET', `/api/intake/batches/${batchId}`, { token: centre })).body.batch.status === 'APPROVED');
  });

  it('every qualifying candidate gets exactly one certificate, verifiable by anyone', async () => {
    const issuance = await waitFor(async () => {
      const r = await api('GET', `/api/certificate/batches/${batchId}/issuance`, { token: centre });
      return r.body.summary?.active === 4 ? r.body : undefined;
    }, { timeout: 60_000 });
    expect(issuance.summary).toMatchObject({ issued: 4, active: 4, skipped: 1 });
    numbers = issuance.certificates.map((c: { id: string; number: string }) => ({ id: c.id, number: c.number }));
    for (const { number } of numbers) {
      await waitFor(async () => (await api('GET', `/api/verify/${number}`)).body.status === 'VALID');
    }
  });

  it('a revoked certificate is reported invalid within seconds', async () => {
    const target = numbers[0]!;
    const t0 = Date.now();
    const r = await api('POST', `/api/certificate/certificates/${target.id}/revoke`, { token: state, body: { reason: 'E2E: reported as fake' } });
    expect(r.status).toBe(200);
    await waitFor(async () => (await api('GET', `/api/verify/${target.number}`)).body.status === 'REVOKED', { timeout: 30_000, interval: 100 });
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it('internal endpoints are not reachable through the gateway', async () => {
    expect((await api('GET', '/api/certificate/internal/journal?after=0')).status).toBe(404);
  });

  it('M-6: with the approvals service stopped, verification keeps answering correctly', async () => {
    compose('stop', 'workflow');
    try {
      expect((await api('GET', '/api/workflow/queue', { token: officer1 })).status).toBeGreaterThanOrEqual(502);
      expect((await api('GET', `/api/verify/${numbers[1]!.number}`)).body.status).toBe('VALID');
      expect((await api('GET', `/api/verify/${numbers[0]!.number}`)).body.status).toBe('REVOKED');
      // Other services still work too.
      expect((await api('GET', `/api/intake/batches/${batchId}`, { token: centre })).status).toBe(200);
    } finally {
      compose('start', 'workflow');
    }
    await waitHealthy('workflow');
    expect((await api('GET', '/api/workflow/queue', { token: officer1 })).status).toBe(200);
  });
});
