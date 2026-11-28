import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { handleOnce, makeEvent, type Principal } from '@skillpass/shared';
import { buildWorkflow } from '../../src/app.js';
import { DEFAULT_CONFIG, type WorkflowService } from '../../src/workflow.js';
import { startTestService, tokenFor, type TestService } from '../../../../tests/support/service.js';
import { CENTRE_A, OFFICER_1, OFFICER_2, OFFICER_3, OFFICER_OTHER, QUALITY, STATE } from '../../../../tests/support/fixtures.js';

const MIGRATIONS = join(import.meta.dirname, '../../drizzle');

describe('workflow (real Postgres + NATS)', () => {
  let svc: TestService<{ service: WorkflowService }>;
  const tokens = new Map<string, string>();
  const tok = (p: Principal) => tokens.get(p.sub)!;

  beforeAll(async () => {
    svc = await startTestService('workflow', MIGRATIONS, (ctx) =>
      buildWorkflow(ctx, { config: { ...DEFAULT_CONFIG, districtQuorum: 2, qualityThreshold: 50 }, sweepIntervalMs: 0 }),
    );
    for (const p of [STATE, QUALITY, CENTRE_A, OFFICER_1, OFFICER_2, OFFICER_3, OFFICER_OTHER]) tokens.set(p.sub, await tokenFor(p));
    for (const [i, o] of [OFFICER_1, OFFICER_2, OFFICER_3, OFFICER_OTHER].entries()) {
      await apply('identity', 'user.upserted', { userId: o.sub, name: o.name, role: o.role, districtId: o.districtId, active: true, version: 1 }, i);
    }
  });
  afterAll(() => svc.drop());

  const db = () => svc.ctx.database.db;

  async function apply(producer: string, type: string, payload: Record<string, unknown>, salt = 0) {
    const e = makeEvent(producer, { type, aggregateType: 'x', aggregateId: String(salt), aggregateVersion: 1, kind: 'snapshot', actor: { system: 'test' }, payload });
    await handleOnce(db(), 'workflow', e, (tx) =>
      type === 'user.upserted' ? svc.parts.service.onOfficerUpserted(tx, e as never) : svc.parts.service.onRevisionSubmitted(tx, e as never),
    );
    return e;
  }

  /** Simulates intake submitting a revision; returns the open district stage id. */
  async function submitRevision(opts: { candidates?: number; unqualified?: number[] } = {}) {
    const batchId = randomUUID();
    const n = opts.candidates ?? 3;
    await apply('intake', 'revision.submitted', {
      batchId,
      revisionNo: 1,
      centreId: CENTRE_A.centreId,
      districtId: 'district-1',
      courseId: randomUUID(),
      courseTitle: 'Electrician',
      ruleVersionId: randomUUID(),
      ruleVersion: 3,
      submittedBy: CENTRE_A.sub,
      candidates: Array.from({ length: n }, (_, i) => ({ candidateId: randomUUID(), name: `Cand ${i}`, qualified: !opts.unqualified?.includes(i), reasons: [] })),
    });
    const r = await db().execute(sql`SELECT id FROM approval_stages WHERE batch_id = ${batchId} AND stage_type = 'DISTRICT_REVIEW'`);
    return { batchId, stageId: r.rows[0]!.id as string };
  }

  const decide = (p: Principal, stageId: string, body: Record<string, unknown>) => svc.call('POST', `/stages/${stageId}/decisions`, { token: tok(p), body });

  async function stagesOf(batchId: string) {
    return (await db().execute(sql`SELECT stage_type, status FROM approval_stages WHERE batch_id = ${batchId} ORDER BY opened_at`)).rows;
  }

  it('redelivered revision.submitted opens the review only once', async () => {
    const batchId = randomUUID();
    const payload = { batchId, revisionNo: 1, centreId: 'centre-a', districtId: 'district-1', courseId: randomUUID(), courseTitle: 'X', ruleVersionId: randomUUID(), ruleVersion: 1, submittedBy: 'c', candidates: [] };
    const e = makeEvent('intake', { type: 'revision.submitted', aggregateType: 'batch', aggregateId: batchId, aggregateVersion: 1, kind: 'trigger', actor: { system: 't' }, payload });
    await handleOnce(db(), 'workflow', e, (tx) => svc.parts.service.onRevisionSubmitted(tx, e as never));
    await handleOnce(db(), 'workflow', e, (tx) => svc.parts.service.onRevisionSubmitted(tx, e as never)); // duplicate
    // Same submission under a different event id (e.g. republished by intake): still one review.
    const e2 = { ...e, eventId: randomUUID() };
    await handleOnce(db(), 'workflow', e2, (tx) => svc.parts.service.onRevisionSubmitted(tx, e2 as never));
    expect(await stagesOf(batchId)).toHaveLength(1);
  });

  it('M-3 / T-4: two officers approving at the same moment advance the batch exactly once (20 rounds)', async () => {
    for (let round = 0; round < 20; round++) {
      const { batchId, stageId } = await submitRevision();
      const [a, b] = await Promise.all([decide(OFFICER_1, stageId, { decision: 'APPROVE' }), decide(OFFICER_2, stageId, { decision: 'APPROVE' })]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect([a.body.advanced, b.body.advanced].filter(Boolean)).toHaveLength(1); // never 0, never 2
      expect(await stagesOf(batchId)).toEqual([
        { stage_type: 'DISTRICT_REVIEW', status: 'PASSED' },
        { stage_type: 'STATE_REVIEW', status: 'OPEN' },
      ]);
      const ev = await db().execute(sql`SELECT count(*)::int AS n FROM outbox WHERE envelope->>'type' = 'revision.status_changed' AND envelope->'payload'->>'batchId' = ${batchId} AND envelope->'payload'->>'stage' = 'STATE_REVIEW'`);
      expect(ev.rows[0]!.n).toBe(1);
    }
  });

  it('M-3: three concurrent approvals with quorum 2 → one advance, the late vote is refused', async () => {
    const { batchId, stageId } = await submitRevision();
    const results = await Promise.all([OFFICER_1, OFFICER_2, OFFICER_3].map((o) => decide(o, stageId, { decision: 'APPROVE' })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 409]);
    expect(results.filter((r) => r.body.advanced)).toHaveLength(1);
    expect(results.find((r) => r.status === 409)!.body.error.code).toBe('STAGE_CLOSED');
    const votes = await db().execute(sql`SELECT count(*)::int AS n FROM stage_votes WHERE batch_id = ${batchId}`);
    expect(votes.rows[0]!.n).toBe(2);
  });

  it('N-1: the same officer cannot vote twice; other districts, centres and wrong roles cannot act', async () => {
    const { stageId } = await submitRevision();
    expect((await decide(OFFICER_1, stageId, { decision: 'APPROVE' })).status).toBe(200);
    expect((await decide(OFFICER_1, stageId, { decision: 'APPROVE' })).body.error.code).toBe('ALREADY_VOTED');
    expect((await decide(OFFICER_OTHER, stageId, { decision: 'APPROVE' })).status).toBe(403);
    expect((await decide(STATE, stageId, { decision: 'APPROVE' })).status).toBe(403); // not their step
    expect((await svc.call('POST', `/stages/${stageId}/decisions`, { token: tok(CENTRE_A), body: { decision: 'APPROVE' } })).status).toBe(403);
    expect((await svc.call('POST', `/stages/${stageId}/decisions`, { body: { decision: 'APPROVE' } })).status).toBe(401);
  });

  it('delegation: one person cannot satisfy the quorum twice (self + delegated authority)', async () => {
    const d = await svc.call('POST', '/delegations', { token: tok(OFFICER_2), body: { delegateId: OFFICER_1.sub, endsAt: new Date(Date.now() + 3600_000).toISOString() } });
    expect(d.status).toBe(201);
    const { stageId, batchId } = await submitRevision();
    expect((await decide(OFFICER_1, stageId, { decision: 'APPROVE' })).status).toBe(200);
    const second = await decide(OFFICER_1, stageId, { decision: 'APPROVE', onBehalfOf: OFFICER_2.sub });
    expect(second.status).toBe(409);
    expect(await stagesOf(batchId)).toEqual([{ stage_type: 'DISTRICT_REVIEW', status: 'OPEN' }]);
    // …and a principal cannot vote after their delegate already used their authority.
    const other = await submitRevision();
    expect((await decide(OFFICER_1, other.stageId, { decision: 'APPROVE', onBehalfOf: OFFICER_2.sub })).status).toBe(200);
    expect((await decide(OFFICER_2, other.stageId, { decision: 'APPROVE' })).body.error.code).toBe('AUTHORITY_ALREADY_USED');
    await svc.call('DELETE', `/delegations/${d.body.id}`, { token: tok(OFFICER_2) });
  });

  it('delegation across districts: the delegate acts for the absent officer and both identities are recorded', async () => {
    const d = await svc.call('POST', '/delegations', { token: tok(OFFICER_2), body: { delegateId: OFFICER_OTHER.sub, endsAt: new Date(Date.now() + 3600_000).toISOString() } });
    const { stageId, batchId } = await submitRevision();
    const q = await svc.call('GET', '/queue', { token: tok(OFFICER_OTHER) });
    expect(q.body.map((s: { id: string }) => s.id)).toContain(stageId);
    expect((await decide(OFFICER_1, stageId, { decision: 'APPROVE' })).status).toBe(200);
    const r = await decide(OFFICER_OTHER, stageId, { decision: 'APPROVE', onBehalfOf: OFFICER_2.sub });
    expect(r.body.advanced).toBe(true);
    const votes = await db().execute(sql`SELECT actual_actor_id, represented_officer_id, delegation_id, district_id, revision_no, rule_version FROM stage_votes WHERE batch_id = ${batchId} ORDER BY created_at`);
    expect(votes.rows[1]).toMatchObject({ actual_actor_id: OFFICER_OTHER.sub, represented_officer_id: OFFICER_2.sub, delegation_id: d.body.id, district_id: 'district-1', revision_no: 1, rule_version: 3 });
    await svc.call('DELETE', `/delegations/${d.body.id}`, { token: tok(OFFICER_2) });
  });

  it('clock skew: a delegation that "starts now" is active immediately even if the app server clock runs ahead of the database', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_000); // the service process thinks it is a minute later than Postgres does
    try {
      const d = await svc.call('POST', '/delegations', { token: tok(OFFICER_3), body: { delegateId: OFFICER_OTHER.sub, endsAt: new Date(Date.now() + 3600_000).toISOString() } });
      expect(d.status).toBe(201);
      const { stageId } = await submitRevision();
      const r = await decide(OFFICER_OTHER, stageId, { decision: 'APPROVE', onBehalfOf: OFFICER_3.sub });
      expect(r.status).toBe(200);
      await svc.call('DELETE', `/delegations/${d.body.id}`, { token: tok(OFFICER_3) });
    } finally {
      vi.useRealTimers();
    }
  });

  it('T-11: expired and revoked delegations cannot be used (checked at action time)', async () => {
    // Expired: create a valid window, then move it into the past (as time passing would).
    const d = await svc.call('POST', '/delegations', { token: tok(OFFICER_3), body: { delegateId: OFFICER_OTHER.sub, endsAt: new Date(Date.now() + 3600_000).toISOString() } });
    await db().execute(sql`UPDATE delegations SET starts_at = now() - interval '2 hours', ends_at = now() - interval '1 second' WHERE id = ${d.body.id}`);
    const { stageId } = await submitRevision();
    const expired = await decide(OFFICER_OTHER, stageId, { decision: 'APPROVE', onBehalfOf: OFFICER_3.sub });
    expect(expired.status).toBe(403);

    const d2 = await svc.call('POST', '/delegations', { token: tok(OFFICER_3), body: { delegateId: OFFICER_OTHER.sub, endsAt: new Date(Date.now() + 3600_000).toISOString() } });
    expect((await svc.call('DELETE', `/delegations/${d2.body.id}`, { token: tok(OFFICER_OTHER) })).status).toBe(403); // delegate cannot revoke
    expect((await svc.call('DELETE', `/delegations/${d2.body.id}`, { token: tok(OFFICER_3) })).status).toBe(200);
    const revoked = await decide(OFFICER_OTHER, stageId, { decision: 'APPROVE', onBehalfOf: OFFICER_3.sub });
    expect(revoked.status).toBe(403);
    // Nobody can act as someone else without a delegation.
    expect((await decide(OFFICER_1, stageId, { decision: 'APPROVE', onBehalfOf: OFFICER_2.sub })).status).toBe(403);
  });

  it('send back needs a reason, closes the stage and publishes RETURNED', async () => {
    const { stageId, batchId } = await submitRevision();
    expect((await decide(OFFICER_1, stageId, { decision: 'RETURN' })).body.error.code).toBe('REASON_REQUIRED');
    const r = await decide(OFFICER_1, stageId, { decision: 'RETURN', reason: 'Row 3 marks look wrong' });
    expect(r.body.revisionStatus).toBe('RETURNED');
    expect((await decide(OFFICER_2, stageId, { decision: 'APPROVE' })).body.error.code).toBe('STAGE_CLOSED');
    const ev = await db().execute(sql`SELECT envelope->'payload' AS p FROM outbox WHERE envelope->>'type' = 'revision.status_changed' AND envelope->'payload'->>'batchId' = ${batchId} ORDER BY seq DESC LIMIT 1`);
    expect(ev.rows[0]!.p).toMatchObject({ status: 'RETURNED', reason: 'Row 3 marks look wrong', version: 2 });
  });

  it('F-6: large batches go through the quality team; the state office gives the final approval with overrides', async () => {
    const { batchId, stageId } = await submitRevision({ candidates: 50, unqualified: [0, 1] });
    await decide(OFFICER_1, stageId, { decision: 'APPROVE' });
    const d2 = await decide(OFFICER_2, stageId, { decision: 'APPROVE' });
    expect(d2.body.nextStage).toBe('QUALITY_REVIEW');
    const qStage = (await svc.call('GET', '/queue', { token: tok(QUALITY) })).body.find((s: { batch_id: string }) => s.batch_id === batchId);
    expect((await decide(QUALITY, qStage.id, { decision: 'APPROVE' })).body.nextStage).toBe('STATE_REVIEW');
    const sStage = (await svc.call('GET', '/queue', { token: tok(STATE) })).body.find((s: { batch_id: string }) => s.batch_id === batchId);
    const detail = await svc.call('GET', `/stages/${sStage.id}`, { token: tok(STATE) });
    const unq = detail.body.candidates.filter((c: { qualified: boolean }) => !c.qualified);
    // N-3: an override without a proper reason is refused; overriding a qualified candidate is refused.
    expect((await decide(STATE, sStage.id, { decision: 'APPROVE', overrides: [{ candidateId: unq[0].candidateId, reason: 'ok' }] })).body.error.code).toBe('OVERRIDE_REASON_REQUIRED');
    const final = await decide(STATE, sStage.id, { decision: 'APPROVE', overrides: [{ candidateId: unq[0].candidateId, reason: 'Medical absence verified by district' }] });
    expect(final.body.revisionStatus).toBe('APPROVED');
    const approved = await db().execute(sql`SELECT envelope->'payload' AS p FROM outbox WHERE envelope->>'type' = 'batch.approved' AND envelope->>'aggregateId' = ${batchId}`);
    const p = approved.rows[0]!.p as { candidates: { candidateId: string; qualified: boolean; override: { by: string; reason: string } | null }[]; approvals: unknown[]; ruleVersion: number };
    expect(p.ruleVersion).toBe(3);
    expect(p.approvals).toHaveLength(4);
    expect(p.candidates.find((c) => c.candidateId === unq[0].candidateId)!.override).toEqual({ by: STATE.sub, reason: 'Medical absence verified by district' });
    expect(p.candidates.find((c) => c.candidateId === unq[1].candidateId)).toMatchObject({ qualified: false, override: null });
  });

  it('M-9: overdue work moves to the delegate, then a colleague, then escalates to the state office', async () => {
    const { stageId } = await submitRevision();
    const assigned = (await db().execute(sql`SELECT assigned_to FROM approval_stages WHERE id = ${stageId}`)).rows[0]!.assigned_to as string;
    expect(assigned).toBeTruthy();
    const assignee = [OFFICER_1, OFFICER_2, OFFICER_3].find((o) => o.sub === assigned)!;
    // The assignee goes on leave and hands their queue to an officer in another district.
    const d = await svc.call('POST', '/delegations', { token: tok(assignee), body: { delegateId: OFFICER_OTHER.sub, endsAt: new Date(Date.now() + 3600_000).toISOString() } });
    expect(d.status).toBe(201);

    const overdue = () => db().execute(sql`UPDATE approval_stages SET due_at = now() - interval '1 minute' WHERE id = ${stageId}`);
    const state = async () => (await db().execute(sql`SELECT assigned_to, reassign_count, escalated_at FROM approval_stages WHERE id = ${stageId}`)).rows[0]!;

    await overdue();
    await svc.parts.service.sweepOverdue();
    expect(await state()).toMatchObject({ assigned_to: OFFICER_OTHER.sub, reassign_count: 1, escalated_at: null });

    await overdue();
    await svc.parts.service.sweepOverdue();
    const s2 = await state();
    expect([OFFICER_1.sub, OFFICER_2.sub, OFFICER_3.sub]).toContain(s2.assigned_to);
    expect(s2.assigned_to).not.toBe(assigned); // the officer on leave is skipped
    expect(s2.reassign_count).toBe(2);

    await overdue();
    await svc.parts.service.sweepOverdue();
    expect((await state()).escalated_at).not.toBeNull();
    const stuck = await svc.call('GET', '/stuck', { token: tok(STATE) });
    expect(stuck.body.map((s: { id: string }) => s.id)).toContain(stageId);
    const events = await db().execute(sql`SELECT type FROM stage_events WHERE stage_id = ${stageId} ORDER BY created_at`);
    expect(events.rows.map((e) => e.type)).toEqual(['OPENED', 'REASSIGNED', 'REASSIGNED', 'ESCALATED']);
    await svc.call('DELETE', `/delegations/${d.body.id}`, { token: tok(assignee) });
  });

  it('M-9: concurrent sweepers (replicas) never double-handle a stage', async () => {
    const { stageId } = await submitRevision();
    await db().execute(sql`UPDATE approval_stages SET due_at = now() - interval '1 minute' WHERE id = ${stageId}`);
    await Promise.all([svc.parts.service.sweepOverdue(), svc.parts.service.sweepOverdue(), svc.parts.service.sweepOverdue()]);
    const s = (await db().execute(sql`SELECT reassign_count FROM approval_stages WHERE id = ${stageId}`)).rows[0]!;
    expect(s.reassign_count).toBe(1);
  });

  it('N-7: every decision is traceable to who, when, on whose authority and under which rule version', async () => {
    const { batchId, stageId } = await submitRevision();
    await decide(OFFICER_1, stageId, { decision: 'APPROVE' });
    const h = await svc.call('GET', `/batches/${batchId}/history`, { token: tok(CENTRE_A) });
    expect(h.body.votes[0]).toMatchObject({ actualActorId: OFFICER_1.sub, actualActorName: OFFICER_1.name, representedOfficerId: OFFICER_1.sub, ruleVersion: 3, revisionNo: 1, decision: 'APPROVE' });
    expect(h.body.votes[0].createdAt).toBeTruthy();
    expect((await svc.call('GET', `/batches/${batchId}/history`, { token: tok(OFFICER_OTHER) })).status).toBe(404);
  });
});
