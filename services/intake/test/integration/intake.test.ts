import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { makeEvent } from '@skillpass/shared';
import { buildIntake } from '../../src/app.js';
import { startTestService, tokenFor, type TestService } from '../../../../tests/support/service.js';
import { CENTRE_A, CENTRE_B, DEFAULT_RULES, OFFICER_1, OFFICER_OTHER, STATE, candidateCsv } from '../../../../tests/support/fixtures.js';
import { waitFor } from '../../../../tests/support/infra.js';
import type { IntakeService } from '../../src/intake.js';

const MIGRATIONS = join(import.meta.dirname, '../../drizzle');

describe('intake (real Postgres + NATS)', () => {
  let svc: TestService<{ service: IntakeService }>;
  let state: string, centreA: string, centreB: string, officer1: string, officerOther: string;
  let courseId: string;

  beforeAll(async () => {
    svc = await startTestService('intake', MIGRATIONS, (ctx) => buildIntake(ctx, { pepper: 'test-pepper' }));
    [state, centreA, centreB, officer1, officerOther] = (await Promise.all([STATE, CENTRE_A, CENTRE_B, OFFICER_1, OFFICER_OTHER].map((p) => tokenFor(p)))) as [string, string, string, string, string];
    const c = await svc.call('POST', '/courses', { token: state, body: { code: 'ELEC-101', title: 'Electrician Basics', rules: DEFAULT_RULES } });
    expect(c.status).toBe(201);
    courseId = c.body.id;
  });
  afterAll(() => svc.drop());

  const count = async (table: string) => Number((await svc.ctx.database.db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${table}`))).rows[0]!.n);

  async function newBatch(token = centreA, course = courseId) {
    const b = await svc.call('POST', '/batches', { token, body: { courseId: course, title: 'Batch' } });
    expect(b.status).toBe(201);
    return b.body.id as string;
  }

  it('M-1: a file with a few bad rows reports exactly what is wrong and saves nothing', async () => {
    const batchId = await newBatch();
    const before = { candidates: await count('candidates'), rows: await count('revision_rows'), outbox: await count('outbox') };
    const good = candidateCsv(5).split('\n');
    good[2] = good[2]!.replace(/,9\d{9},/, ',12345,'); // bad phone in data row 2
    good[4] = good[4]!.replace(/,90,70,80$/, ',90,170,80'); // theory out of range in data row 4
    const res = await svc.call('POST', `/batches/${batchId}/candidates`, { token: centreA, text: good.join('\n') });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INVALID_ROWS');
    expect(res.body.error.details.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ row: 2, field: 'phone' }), expect.objectContaining({ row: 4, field: 'theory' })]),
    );
    expect(await count('candidates')).toBe(before.candidates);
    expect(await count('revision_rows')).toBe(before.rows);
    expect(await count('outbox')).toBe(before.outbox);
  });

  it('M-2 + A-1: each submitted revision keeps the rule version it was judged by; new ones use the new version', async () => {
    const early = await newBatch();
    // Candidate 0 scores theory 70: passes v1 (min 40), fails v2 (min 75).
    expect((await svc.call('POST', `/batches/${early}/candidates`, { token: centreA, text: candidateCsv(3) })).status).toBe(200);
    const s1 = await svc.call('POST', `/batches/${early}/submit`, { token: centreA });
    expect(s1.body).toMatchObject({ ruleVersion: 1, qualified: 3, total: 3 });

    const raised = { ...DEFAULT_RULES, components: [{ ...DEFAULT_RULES.components[0], minMarks: 75 }, DEFAULT_RULES.components[1]] };
    const v2 = await svc.call('POST', `/courses/${courseId}/rules`, { token: state, body: { rules: raised, note: 'raise theory pass mark' } });
    expect(v2.body.version).toBe(2);

    const late = await newBatch();
    await svc.call('POST', `/batches/${late}/candidates`, { token: centreA, text: candidateCsv(3) });
    const s2 = await svc.call('POST', `/batches/${late}/submit`, { token: centreA });
    expect(s2.body).toMatchObject({ ruleVersion: 2, qualified: 0, total: 3 });

    // The early batch still shows the v1 decision, with reasons, after the change.
    const earlyView = await svc.call('GET', `/batches/${early}`, { token: centreA });
    expect(earlyView.body.current.ruleVersion.version).toBe(1);
    expect(earlyView.body.current.candidates.every((c: { qualified: boolean }) => c.qualified)).toBe(true);
    const lateView = await svc.call('GET', `/batches/${late}`, { token: centreA });
    expect(lateView.body.current.candidates[0].reasons.find((r: { criterion: string }) => r.criterion === 'theory')).toMatchObject({ passed: false, required: '>= 75/100' });

    // Every evaluation row records its rule version.
    const evs = await svc.ctx.database.db.execute(sql`SELECT DISTINCT e.batch_id, rv.version FROM evaluations e JOIN rule_versions rv ON rv.id = e.rule_version_id WHERE e.batch_id IN (${early}, ${late}) ORDER BY rv.version`);
    expect(evs.rows.map((r) => r.version)).toEqual([1, 2]);

    // Rule versions are immutable: the runtime has no update path, and history is complete.
    const versions = await svc.call('GET', `/courses/${courseId}/rules`, { token: officer1 });
    expect(versions.body.map((v: { version: number }) => v.version)).toEqual([2, 1]);
  });

  it('A-1: a sent-back revision is kept; the fix is a new revision judged by the rule current at resubmission', async () => {
    const batchId = await newBatch();
    await svc.call('POST', `/batches/${batchId}/candidates`, { token: centreA, text: candidateCsv(2) });
    await svc.call('POST', `/batches/${batchId}/submit`, { token: centreA });
    // Uploading into a submitted revision is refused.
    expect((await svc.call('POST', `/batches/${batchId}/candidates`, { token: centreA, text: candidateCsv(2) })).status).toBe(409);

    // Simulate workflow sending it back (snapshot event, as the consumer would apply it).
    await svc.ctx.database.db.transaction((tx) =>
      svc.parts.service.applyWorkflowStatus(tx, makeEvent('workflow', { type: 'revision.status_changed', aggregateType: 'batch', aggregateId: batchId, aggregateVersion: 2, kind: 'snapshot', actor: { userId: OFFICER_1.sub }, payload: { batchId, revisionNo: 1, status: 'RETURNED', stage: 'DISTRICT_REVIEW', reason: 'fix marks', version: 2 } })),
    );
    const r2 = await svc.call('POST', `/batches/${batchId}/revisions`, { token: centreA });
    expect(r2.body.revisionNo).toBe(2);
    const view = await svc.call('GET', `/batches/${batchId}`, { token: centreA });
    expect(view.body.revisions.map((r: { revisionNo: number; status: string }) => `${r.revisionNo}:${r.status}`)).toEqual(['1:RETURNED', '2:DRAFT']);
    expect(view.body.current.candidates).toHaveLength(2); // copied forward
    expect(view.body.current.preview).toBe(true);
  });

  it('T-14: an older workflow status snapshot arriving late does not overwrite a newer one', async () => {
    const batchId = await newBatch();
    await svc.call('POST', `/batches/${batchId}/candidates`, { token: centreA, text: candidateCsv(1) });
    await svc.call('POST', `/batches/${batchId}/submit`, { token: centreA });
    const ev = (version: number, status: string) =>
      makeEvent('workflow', { type: 'revision.status_changed', aggregateType: 'batch', aggregateId: batchId, aggregateVersion: version, kind: 'snapshot', actor: { system: 'workflow' }, payload: { batchId, revisionNo: 1, status, stage: null, reason: null, version } });
    await svc.ctx.database.db.transaction((tx) => svc.parts.service.applyWorkflowStatus(tx, ev(3, 'APPROVED') as never));
    await svc.ctx.database.db.transaction((tx) => svc.parts.service.applyWorkflowStatus(tx, ev(2, 'IN_REVIEW') as never));
    const view = await svc.call('GET', `/batches/${batchId}`, { token: centreA });
    expect(view.body.batch.status).toBe('APPROVED');
  });

  it('T-12: centres and officers cannot see or change batches outside their scope', async () => {
    const batchId = await newBatch(centreA);
    expect((await svc.call('GET', `/batches/${batchId}`, { token: centreB })).status).toBe(404);
    expect((await svc.call('POST', `/batches/${batchId}/candidates`, { token: centreB, text: candidateCsv(1) })).status).toBe(404);
    expect((await svc.call('GET', `/batches/${batchId}`, { token: officerOther })).status).toBe(404);
    expect((await svc.call('GET', `/batches/${batchId}`, { token: officer1 })).status).toBe(200);
    expect((await svc.call('POST', `/courses/${courseId}/rules`, { token: centreA, body: { rules: DEFAULT_RULES } })).status).toBe(403);
    expect((await svc.call('GET', `/batches/${batchId}`)).status).toBe(401);
    const list = await svc.call('GET', '/batches', { token: centreB });
    expect(list.body.find((b: { id: string }) => b.id === batchId)).toBeUndefined();
  });

  it('A-7: the same person uploaded by two centres is one candidate', async () => {
    const a = await newBatch(centreA);
    const b = await newBatch(centreB);
    const csv = candidateCsv(1, { seed: 'samep' });
    await svc.call('POST', `/batches/${a}/candidates`, { token: centreA, text: csv });
    await svc.call('POST', `/batches/${b}/candidates`, { token: centreB, text: csv });
    const va = await svc.call('GET', `/batches/${a}`, { token: centreA });
    const vb = await svc.call('GET', `/batches/${b}`, { token: centreB });
    expect(va.body.current.candidates[0].candidateId).toBe(vb.body.current.candidates[0].candidateId);
  });

  it('submission emits revision.submitted through the outbox to JetStream', async () => {
    const c = await svc.call('POST', '/courses', { token: state, body: { code: 'PLMB-101', title: 'Plumbing', rules: DEFAULT_RULES } });
    const batchId = await newBatch(centreA, c.body.id);
    await svc.call('POST', `/batches/${batchId}/candidates`, { token: centreA, text: candidateCsv(2, { fail: [1] }) });
    await svc.call('POST', `/batches/${batchId}/submit`, { token: centreA });
    const row = await waitFor(async () => {
      const r = await svc.ctx.database.db.execute(sql`SELECT envelope, published_at FROM outbox WHERE envelope->>'type' = 'revision.submitted' AND envelope->>'aggregateId' = ${batchId}`);
      return r.rows[0]?.published_at ? r.rows[0] : undefined;
    });
    const payload = (row.envelope as { payload: { candidates: { qualified: boolean }[]; ruleVersion: number } }).payload;
    expect(payload.candidates.map((c) => c.qualified)).toEqual([true, false]);
  });
});
