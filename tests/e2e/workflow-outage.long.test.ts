import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { candidateCsv, DEFAULT_RULES } from '../support/fixtures.js';
import { sleep, waitFor } from '../support/infra.js';
import { api, compose, log, login, query, waitHealthy } from './support.js';

const OUTAGE_MS = Number(process.env.OUTAGE_MS ?? 10 * 60_000);
const CHECK_EVERY_MS = 15_000;

/**
 * Moment 6 at full length (opt-in: E2E_LONG=1). The approvals service is down for ten real
 * minutes. Public and partner verification are checked throughout, and an approval accepted
 * immediately before the outage, whose event had not yet left the workflow service, must survive.
 */
describe.skipIf(!process.env.E2E_LONG)('M-6 long: approvals service down for ten minutes', () => {
  afterAll(() => {
    for (const s of ['nats', 'workflow']) {
      try {
        compose('unpause', s);
      } catch {
        /* not paused */
      }
      try {
        compose('start', s);
      } catch {
        /* ignore */
      }
    }
  });

  it(`verification answers correctly for ${OUTAGE_MS / 60_000} minutes and the last approval before the outage is not lost`, async () => {
    const [state, centre, officer1, officer2] = (await Promise.all(['state', 'centre-a', 'officer1', 'officer2'].map(login))) as [string, string, string, string];
    const stage = async (token: string, batchId: string) =>
      waitFor(async () => ((await api('GET', '/api/workflow/queue', { token })).body as { batch_id: string; id: string }[]).find((s) => s.batch_id === batchId), { timeout: 60_000, interval: 300 });
    const batch = async (n: number) => {
      const code = `OUT-${randomBytes(3).toString('hex').toUpperCase()}`;
      const course = await api('POST', '/api/intake/courses', { token: state, body: { code, title: 'Outage course', rules: DEFAULT_RULES } });
      const b = await api('POST', '/api/intake/batches', { token: centre, body: { courseId: course.body.id, title: code } });
      await api('POST', `/api/intake/batches/${b.body.id}/candidates`, { token: centre, csv: candidateCsv(n, { seed: randomBytes(4).toString('hex') }) });
      await api('POST', `/api/intake/batches/${b.body.id}/submit`, { token: centre });
      const s1 = await stage(officer1, b.body.id);
      await api('POST', `/api/workflow/stages/${s1.id}/decisions`, { token: officer1, body: { decision: 'APPROVE' } });
      await api('POST', `/api/workflow/stages/${s1.id}/decisions`, { token: officer2, body: { decision: 'APPROVE' } });
      return { batchId: b.body.id as string, finalStage: await stage(state, b.body.id) };
    };

    // Known answers: one valid and one revoked certificate, plus a partner key.
    const known = await batch(2);
    await api('POST', `/api/workflow/stages/${known.finalStage.id}/decisions`, { token: state, body: { decision: 'APPROVE' } });
    const issued = await waitFor(async () => {
      const r = await api('GET', `/api/certificate/batches/${known.batchId}/issuance`, { token: state });
      return r.body.summary?.active === 2 ? r.body.certificates : undefined;
    }, { timeout: 120_000 });
    const [valid, revoked] = issued as { id: string; number: string }[];
    await api('POST', `/api/certificate/certificates/${revoked!.id}/revoke`, { token: state, body: { reason: 'outage test: revoked before the outage' } });
    await waitFor(async () => (await api('GET', `/api/verify/${revoked!.number}`)).body.status === 'REVOKED');
    const partner = await api('POST', '/api/partners/', { token: state, body: { name: 'Outage portal' } });
    const key = (await api('POST', `/api/partners/${partner.body.id}/keys`, { token: state, body: {} })).body.apiKey as string;
    await waitFor(async () => (await api('POST', '/api/partner/v1/verify', { headers: { 'x-api-key': key }, body: { certificates: [{ number: valid!.number }] } })).status === 200, { timeout: 30_000 });

    // The approval accepted just before the outage. Pausing NATS keeps its event in the workflow
    // outbox, so at the moment workflow dies the event has provably not been published.
    const last = await batch(3);
    compose('pause', 'nats');
    let approval;
    try {
      approval = await api('POST', `/api/workflow/stages/${last.finalStage.id}/decisions`, { token: state, body: { decision: 'APPROVE' } });
      expect(approval.status).toBe(200);
      expect(approval.body.revisionStatus).toBe('APPROVED');
      compose('kill', 'workflow'); // the outage starts: SIGKILL, no graceful shutdown
    } finally {
      compose('unpause', 'nats');
    }
    const unpublished = await query<{ n: number }>('workflow', `SELECT count(*)::int AS n FROM outbox WHERE envelope->>'type' = 'batch.approved' AND envelope->>'aggregateId' = $1 AND published_at IS NULL`, [last.batchId]);
    log('approval accepted; batch.approved still in the workflow outbox at outage start', unpublished[0]);
    expect(unpublished[0]!.n).toBe(1);
    const outageStart = Date.now();

    let checks = 0;
    while (Date.now() - outageStart < OUTAGE_MS) {
      const [pv, pr, ptn, wf, intake] = await Promise.all([
        api('GET', `/api/verify/${valid!.number}`),
        api('GET', `/api/verify/${revoked!.number}`),
        api('POST', '/api/partner/v1/verify', { headers: { 'x-api-key': key }, body: { certificates: [{ number: valid!.number }, { number: revoked!.number }] } }),
        api('GET', '/api/workflow/queue', { token: officer1 }),
        api('GET', `/api/intake/batches/${known.batchId}`, { token: centre }),
      ]);
      expect(pv.body.status, `public VALID at +${Date.now() - outageStart}ms`).toBe('VALID');
      expect(pr.body.status).toBe('REVOKED');
      expect(ptn.status).toBe(200);
      expect(ptn.body.results.map((r: { status: string }) => r.status)).toEqual(['VALID', 'REVOKED']);
      expect(wf.status).toBeGreaterThanOrEqual(502); // the approvals service really is down
      expect(intake.status).toBe(200);
      checks++;
      await sleep(CHECK_EVERY_MS);
    }
    log('outage over', { minutes: (Date.now() - outageStart) / 60_000, checks, allCorrect: true });

    compose('start', 'workflow');
    await waitHealthy('workflow');
    // The approval made just before the outage was not lost: its certificates are issued.
    await waitFor(async () => (await api('GET', `/api/certificate/batches/${last.batchId}/issuance`, { token: state })).body.summary?.active === 3, { timeout: 120_000 });
    await waitFor(async () => (await api('GET', `/api/intake/batches/${last.batchId}`, { token: centre })).body.batch.status === 'APPROVED');
    log('approval from just before the outage survived', { batchId: last.batchId, certificates: 3 });
  });
});
