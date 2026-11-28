import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  type Db,
  type EventEnvelope,
  type Principal,
  type Tx,
  badRequest,
  conflict,
  enqueue,
  forbidden,
  makeEvent,
  notFound,
  pgConstraint,
  pgErrorCode,
  withRetry,
} from '@skillpass/shared';
import {
  approvalStages,
  delegations,
  officers,
  overrides,
  revisionCandidates,
  revisions,
  stageEvents,
  stageVotes,
} from './schema.js';

export const PRODUCER = 'workflow';

export type StageType = 'DISTRICT_REVIEW' | 'QUALITY_REVIEW' | 'STATE_REVIEW';
export type Decision = 'APPROVE' | 'RETURN' | 'REJECT';

export interface WorkflowConfig {
  districtQuorum: number;
  qualityThreshold: number;
  slaMs: Record<StageType, number>;
  maxReassignments: number;
}

export const DEFAULT_CONFIG: WorkflowConfig = {
  districtQuorum: 2,
  qualityThreshold: 50,
  slaMs: { DISTRICT_REVIEW: 48 * 3600_000, QUALITY_REVIEW: 48 * 3600_000, STATE_REVIEW: 24 * 3600_000 },
  maxReassignments: 2,
};

export interface RevisionSubmitted {
  batchId: string;
  revisionNo: number;
  centreId: string;
  districtId: string;
  courseId: string;
  courseTitle: string;
  ruleVersionId: string;
  ruleVersion: number;
  submittedBy: string;
  candidates: { candidateId: string; name: string; qualified: boolean; reasons: unknown }[];
}

export interface DecisionInput {
  decision: Decision;
  reason?: string;
  /** Officer whose authority is being used (delegation). Omit to act as yourself. */
  onBehalfOf?: string;
  /** State office only, on APPROVE: certify these ineligible candidates anyway. */
  overrides?: { candidateId: string; reason: string }[];
}

export interface BatchApprovedPayload {
  batchId: string;
  revisionNo: number;
  centreId: string;
  districtId: string;
  courseId: string;
  courseTitle: string;
  ruleVersionId: string;
  ruleVersion: number;
  approvals: { stage: string; actorId: string; representedOfficerId: string; delegationId: string | null; at: string }[];
  candidates: { candidateId: string; name: string; qualified: boolean; override: { by: string; reason: string } | null }[];
}

type Stage = typeof approvalStages.$inferSelect;
type Revision = typeof revisions.$inferSelect;

const STAGE_ROLE: Record<StageType, Principal['role']> = {
  DISTRICT_REVIEW: 'DISTRICT_OFFICER',
  QUALITY_REVIEW: 'QUALITY',
  STATE_REVIEW: 'STATE',
};

export class WorkflowService {
  constructor(
    private readonly db: Db,
    private readonly config: WorkflowConfig = DEFAULT_CONFIG,
    private readonly onCommit: () => void = () => undefined,
  ) {}

  // ---------------------------------------------------------------- intake → workflow

  /** Idempotent by (batchId, revisionNo): a redelivered submission is a no-op. */
  async onRevisionSubmitted(tx: Tx, e: EventEnvelope<RevisionSubmitted>) {
    const s = e.payload;
    const inserted = await tx
      .insert(revisions)
      .values({
        batchId: s.batchId,
        revisionNo: s.revisionNo,
        centreId: s.centreId,
        districtId: s.districtId,
        courseId: s.courseId,
        courseTitle: s.courseTitle,
        ruleVersionId: s.ruleVersionId,
        ruleVersion: s.ruleVersion,
        candidateCount: s.candidates.length,
        qualifiedCount: s.candidates.filter((c) => c.qualified).length,
        status: 'IN_REVIEW',
        currentStage: 'DISTRICT_REVIEW',
        submittedBy: s.submittedBy,
      })
      .onConflictDoNothing()
      .returning();
    if (inserted.length === 0) return;
    if (s.candidates.length) {
      await tx.insert(revisionCandidates).values(
        s.candidates.map((c) => ({ batchId: s.batchId, revisionNo: s.revisionNo, candidateId: c.candidateId, name: c.name, qualified: c.qualified, reasons: c.reasons ?? [] })),
      );
    }
    await this.openStage(tx, inserted[0]!, 'DISTRICT_REVIEW');
    await this.emitStatus(tx, inserted[0]!, { system: PRODUCER });
  }

  async onOfficerUpserted(tx: Tx, e: EventEnvelope<{ userId: string; name: string; role: string; districtId?: string | null; active: boolean; version: number }>) {
    const o = e.payload;
    await tx
      .insert(officers)
      .values({ userId: o.userId, name: o.name, role: o.role, districtId: o.districtId ?? null, active: o.active, version: o.version })
      .onConflictDoUpdate({
        target: officers.userId,
        set: { name: o.name, role: o.role, districtId: o.districtId ?? null, active: o.active, version: o.version },
        setWhere: sql`${officers.version} < ${o.version}`,
      });
  }

  // ---------------------------------------------------------------- stages

  private async openStage(tx: Tx, rev: Revision, stageType: StageType) {
    const assignee = stageType === 'DISTRICT_REVIEW' ? await this.pickOfficer(tx, rev.districtId, []) : null;
    const [stage] = await tx
      .insert(approvalStages)
      .values({
        batchId: rev.batchId,
        revisionNo: rev.revisionNo,
        stageType,
        districtId: rev.districtId,
        quorum: stageType === 'DISTRICT_REVIEW' ? this.config.districtQuorum : 1,
        assignedTo: assignee,
        dueAt: sql`now() + make_interval(secs => ${this.config.slaMs[stageType] / 1000})`,
      })
      .returning();
    await tx.insert(stageEvents).values({ stageId: stage!.id, type: 'OPENED', toUser: assignee, detail: stageType });
    return stage!;
  }

  /**
   * Least-loaded active district officer who is not away (no active outgoing delegation) and not
   * in `exclude`. Returns null when nobody is available (the sweeper then escalates).
   */
  private async pickOfficer(tx: Tx, districtId: string, exclude: string[]): Promise<string | null> {
    const res = await tx.execute(sql`
      SELECT o.user_id
        FROM officers o
       WHERE o.role = 'DISTRICT_OFFICER' AND o.active AND o.district_id = ${districtId}
         AND NOT (o.user_id = ANY(${toPgArray(exclude)}::text[]))
         AND NOT EXISTS (SELECT 1 FROM delegations d WHERE d.delegator_id = o.user_id AND d.revoked_at IS NULL AND now() >= d.starts_at AND now() < d.ends_at)
       ORDER BY (SELECT count(*) FROM approval_stages s WHERE s.assigned_to = o.user_id AND s.status = 'OPEN'), o.user_id
       LIMIT 1`);
    return (res.rows[0]?.user_id as string | undefined) ?? null;
  }

  private async emitStatus(tx: Tx, rev: Revision, actor: { userId?: string; role?: string; system?: string; onBehalfOf?: string | null; delegationId?: string | null }) {
    await enqueue(
      tx,
      makeEvent(PRODUCER, {
        type: 'revision.status_changed',
        aggregateType: 'batch',
        aggregateId: rev.batchId,
        aggregateVersion: rev.statusVersion,
        kind: 'snapshot',
        actor,
        payload: {
          batchId: rev.batchId,
          revisionNo: rev.revisionNo,
          centreId: rev.centreId,
          districtId: rev.districtId,
          status: rev.status,
          stage: rev.currentStage,
          reason: rev.decisionReason,
          version: rev.statusVersion,
        },
      }),
    );
  }

  private async updateRevision(tx: Tx, rev: Revision, patch: Partial<Pick<Revision, 'status' | 'currentStage' | 'decisionReason'>>) {
    const [updated] = await tx
      .update(revisions)
      .set({ ...patch, statusVersion: sql`${revisions.statusVersion} + 1`, updatedAt: sql`now()` })
      .where(and(eq(revisions.batchId, rev.batchId), eq(revisions.revisionNo, rev.revisionNo)))
      .returning();
    return updated!;
  }

  /**
   * One decision on one stage, in one transaction:
   *   lock stage row → check authority (incl. delegation, validated *now*) → insert vote →
   *   count → maybe advance → outbox.
   * The FOR UPDATE lock serializes concurrent decisions on the same stage, so the second officer
   * always sees the first officer's vote: the batch advances exactly once, never zero times.
   */
  async decide(p: Principal, stageId: string, input: DecisionInput) {
    const result = await withRetry(() =>
      this.db.transaction(async (tx) => {
        const [stage] = await tx.select().from(approvalStages).where(eq(approvalStages.id, stageId)).for('update');
        if (!stage) throw notFound('Stage');
        const [rev] = await tx
          .select()
          .from(revisions)
          .where(and(eq(revisions.batchId, stage.batchId), eq(revisions.revisionNo, stage.revisionNo)));
        if (!rev) throw notFound('Revision');

        const authority = await this.authorize(tx, p, stage, input.onBehalfOf);
        if (stage.status !== 'OPEN') throw conflict('STAGE_CLOSED', `This stage is already ${stage.status}`);
        if (input.decision !== 'APPROVE' && (!input.reason || input.reason.trim().length < 5)) {
          throw badRequest('REASON_REQUIRED', 'A reason (at least 5 characters) is required to send back or reject');
        }
        if (input.overrides?.length && (stage.stageType !== 'STATE_REVIEW' || input.decision !== 'APPROVE')) {
          throw badRequest('OVERRIDE_NOT_ALLOWED', 'Overrides are only possible when the state office approves');
        }

        const prior = await tx
          .select({ actual: stageVotes.actualActorId, represented: stageVotes.representedOfficerId })
          .from(stageVotes)
          .where(eq(stageVotes.stageId, stage.id));
        if (prior.some((v) => v.actual === p.sub)) throw conflict('ALREADY_VOTED', 'You have already decided on this stage');
        if (prior.some((v) => v.represented === authority.represented)) {
          throw conflict('AUTHORITY_ALREADY_USED', 'A decision with this officer\'s authority has already been recorded');
        }

        try {
          await tx.insert(stageVotes).values({
            stageId: stage.id,
            decision: input.decision,
            reason: input.reason ?? null,
            actualActorId: p.sub,
            actualActorName: p.name,
            actorRole: p.role,
            representedOfficerId: authority.represented,
            delegationId: authority.delegationId,
            districtId: stage.districtId,
            batchId: stage.batchId,
            revisionNo: stage.revisionNo,
            ruleVersionId: rev.ruleVersionId,
            ruleVersion: rev.ruleVersion,
          });
        } catch (err) {
          // Final enforcement by the database (see stage_votes unique constraints).
          if (pgErrorCode(err) === '23505') throw conflict('ALREADY_VOTED', `Duplicate decision (${pgConstraint(err)})`);
          throw err;
        }
        await tx.insert(stageEvents).values({
          stageId: stage.id,
          type: 'VOTE',
          fromUser: p.sub,
          toUser: authority.represented,
          detail: `${input.decision}${authority.delegationId ? ` via delegation ${authority.delegationId}` : ''}`,
        });
        const actor = { userId: p.sub, role: p.role, onBehalfOf: authority.delegationId ? authority.represented : null, delegationId: authority.delegationId };
        await enqueue(
          tx,
          makeEvent(PRODUCER, {
            type: 'stage.vote_recorded',
            aggregateType: 'stage',
            aggregateId: stage.id,
            aggregateVersion: prior.length + 1,
            kind: 'trigger',
            actor,
            payload: { stageId: stage.id, batchId: stage.batchId, revisionNo: stage.revisionNo, districtId: stage.districtId, centreId: rev.centreId, decision: input.decision, actualActorId: p.sub, representedOfficerId: authority.represented, delegationId: authority.delegationId },
          }),
        );

        if (input.decision !== 'APPROVE') {
          const closed = input.decision === 'RETURN' ? 'RETURNED' : 'REJECTED';
          await tx.update(approvalStages).set({ status: closed, closedAt: sql`now()` }).where(eq(approvalStages.id, stage.id));
          await tx.insert(stageEvents).values({ stageId: stage.id, type: 'CLOSED', detail: closed });
          const updated = await this.updateRevision(tx, rev, { status: closed, decisionReason: input.reason!.trim() });
          await this.emitStatus(tx, updated, actor);
          return { stage: { ...stage, status: closed }, advanced: false, revisionStatus: closed };
        }

        const approvals = prior.length + 1; // every prior vote on an OPEN stage is an approval
        if (approvals < stage.quorum) return { stage, advanced: false, approvals, quorum: stage.quorum, revisionStatus: rev.status };

        await tx.update(approvalStages).set({ status: 'PASSED', closedAt: sql`now()` }).where(eq(approvalStages.id, stage.id));
        await tx.insert(stageEvents).values({ stageId: stage.id, type: 'CLOSED', detail: 'PASSED' });

        if (stage.stageType === 'STATE_REVIEW') {
          await this.finalApprove(tx, p, stage, rev, input.overrides ?? [], actor);
          return { stage: { ...stage, status: 'PASSED' }, advanced: true, revisionStatus: 'APPROVED' };
        }
        const next: StageType =
          stage.stageType === 'DISTRICT_REVIEW' && rev.candidateCount >= this.config.qualityThreshold ? 'QUALITY_REVIEW' : 'STATE_REVIEW';
        await this.openStage(tx, rev, next);
        const updated = await this.updateRevision(tx, rev, { currentStage: next });
        await this.emitStatus(tx, updated, actor);
        return { stage: { ...stage, status: 'PASSED' }, advanced: true, nextStage: next, revisionStatus: 'IN_REVIEW' };
      }),
    );
    this.onCommit();
    return result;
  }

  /** Whose authority is used, validated inside the decision transaction. */
  private async authorize(tx: Tx, p: Principal, stage: Stage, onBehalfOf?: string) {
    const stageType = stage.stageType as StageType;
    if (p.role !== STAGE_ROLE[stageType]) throw forbidden(`Only ${STAGE_ROLE[stageType]} can decide at ${stageType}`);
    if (!onBehalfOf || onBehalfOf === p.sub) {
      if (stageType === 'DISTRICT_REVIEW' && p.districtId !== stage.districtId) throw forbidden('This batch is outside your district');
      return { represented: p.sub, delegationId: null as string | null };
    }
    if (stageType !== 'DISTRICT_REVIEW') throw forbidden('Delegation applies to district review only');
    // FOR SHARE: a concurrent revocation (FOR UPDATE) waits for us, or we see it revoked.
    const res = await tx.execute(sql`
      SELECT id FROM delegations
       WHERE delegator_id = ${onBehalfOf} AND delegate_id = ${p.sub} AND district_id = ${stage.districtId}
         AND revoked_at IS NULL AND starts_at <= now() AND ends_at > now()
       ORDER BY created_at DESC LIMIT 1
       FOR SHARE`);
    const id = res.rows[0]?.id as string | undefined;
    if (!id) throw forbidden('No active delegation from that officer (it may have expired or been revoked)');
    return { represented: onBehalfOf, delegationId: id };
  }

  private async finalApprove(
    tx: Tx,
    p: Principal,
    stage: Stage,
    rev: Revision,
    requested: { candidateId: string; reason: string }[],
    actor: { userId: string; role: string; onBehalfOf: string | null; delegationId: string | null },
  ) {
    const cands = await tx
      .select()
      .from(revisionCandidates)
      .where(and(eq(revisionCandidates.batchId, rev.batchId), eq(revisionCandidates.revisionNo, rev.revisionNo)));
    const byId = new Map(cands.map((c) => [c.candidateId, c]));
    for (const o of requested) {
      const c = byId.get(o.candidateId);
      if (!c) throw badRequest('UNKNOWN_CANDIDATE', `Candidate ${o.candidateId} is not in this revision`);
      if (c.qualified) throw badRequest('OVERRIDE_NOT_NEEDED', `Candidate ${o.candidateId} already qualifies`);
      if (!o.reason || o.reason.trim().length < 10) throw badRequest('OVERRIDE_REASON_REQUIRED', 'Each override needs a reason of at least 10 characters');
    }
    if (requested.length) {
      await tx.insert(overrides).values(requested.map((o) => ({ stageId: stage.id, candidateId: o.candidateId, reason: o.reason.trim(), actorId: p.sub })));
    }
    const overridden = new Map(requested.map((o) => [o.candidateId, { by: p.sub, reason: o.reason.trim() }]));
    const votes = await tx
      .select({ stage: approvalStages.stageType, v: stageVotes })
      .from(stageVotes)
      .innerJoin(approvalStages, eq(approvalStages.id, stageVotes.stageId))
      .where(and(eq(stageVotes.batchId, rev.batchId), eq(stageVotes.revisionNo, rev.revisionNo), eq(stageVotes.decision, 'APPROVE')))
      .orderBy(asc(stageVotes.createdAt));
    const updated = await this.updateRevision(tx, rev, { status: 'APPROVED', currentStage: null });
    const payload: BatchApprovedPayload = {
      batchId: rev.batchId,
      revisionNo: rev.revisionNo,
      centreId: rev.centreId,
      districtId: rev.districtId,
      courseId: rev.courseId,
      courseTitle: rev.courseTitle,
      ruleVersionId: rev.ruleVersionId,
      ruleVersion: rev.ruleVersion,
      approvals: votes.map(({ stage: s, v }) => ({ stage: s, actorId: v.actualActorId, representedOfficerId: v.representedOfficerId, delegationId: v.delegationId, at: v.createdAt.toISOString() })),
      candidates: cands.map((c) => ({ candidateId: c.candidateId, name: c.name, qualified: c.qualified, override: overridden.get(c.candidateId) ?? null })),
    };
    await enqueue(
      tx,
      makeEvent(PRODUCER, { type: 'batch.approved', aggregateType: 'batch', aggregateId: rev.batchId, aggregateVersion: updated.statusVersion, kind: 'trigger', actor, payload }),
    );
    await this.emitStatus(tx, updated, actor);
  }

  // ---------------------------------------------------------------- queries

  /** What is waiting for this person: own scope plus anything they hold an active delegation for. */
  async queue(p: Principal) {
    if (p.role === 'DISTRICT_OFFICER') {
      const res = await this.db.execute(sql`
        SELECT s.*, r.centre_id, r.course_title, r.candidate_count, r.qualified_count, r.rule_version,
               d.id AS delegation_id, d.delegator_id AS on_behalf_of,
               (SELECT count(*)::int FROM stage_votes v WHERE v.stage_id = s.id) AS votes
          FROM approval_stages s
          JOIN revisions r ON r.batch_id = s.batch_id AND r.revision_no = s.revision_no
          LEFT JOIN delegations d ON d.delegate_id = ${p.sub} AND d.district_id = s.district_id
                                 AND d.revoked_at IS NULL AND now() >= d.starts_at AND now() < d.ends_at
         WHERE s.status = 'OPEN' AND s.stage_type = 'DISTRICT_REVIEW'
           AND (s.district_id = ${p.districtId ?? '-'} OR d.id IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM stage_votes v WHERE v.stage_id = s.id AND v.actual_actor_id = ${p.sub})
         ORDER BY s.due_at`);
      return res.rows;
    }
    const stageType = p.role === 'QUALITY' ? 'QUALITY_REVIEW' : p.role === 'STATE' ? 'STATE_REVIEW' : null;
    if (!stageType) throw forbidden();
    const res = await this.db.execute(sql`
      SELECT s.*, r.centre_id, r.course_title, r.candidate_count, r.qualified_count, r.rule_version
        FROM approval_stages s JOIN revisions r ON r.batch_id = s.batch_id AND r.revision_no = s.revision_no
       WHERE s.status = 'OPEN' AND s.stage_type = ${stageType}
       ORDER BY s.due_at`);
    return res.rows;
  }

  /** State office: everything overdue or escalated. */
  async stuck() {
    const res = await this.db.execute(sql`
      SELECT s.*, r.centre_id, r.course_title, (s.due_at < now()) AS overdue
        FROM approval_stages s JOIN revisions r ON r.batch_id = s.batch_id AND r.revision_no = s.revision_no
       WHERE s.status = 'OPEN' AND (s.due_at < now() OR s.escalated_at IS NOT NULL)
       ORDER BY s.due_at`);
    return res.rows;
  }

  async history(p: Principal, batchId: string) {
    const revs = await this.db.select().from(revisions).where(eq(revisions.batchId, batchId)).orderBy(asc(revisions.revisionNo));
    if (revs.length === 0) throw notFound('Batch');
    const r0 = revs[0]!;
    const visible =
      p.role === 'STATE' || p.role === 'QUALITY' || (p.role === 'CENTRE' && p.centreId === r0.centreId) || (p.role === 'DISTRICT_OFFICER' && p.districtId === r0.districtId);
    if (!visible) throw notFound('Batch');
    const stages = await this.db.select().from(approvalStages).where(eq(approvalStages.batchId, batchId)).orderBy(asc(approvalStages.openedAt));
    const stageIds = stages.map((s) => s.id);
    const votes = stageIds.length ? await this.db.select().from(stageVotes).where(inArray(stageVotes.stageId, stageIds)).orderBy(asc(stageVotes.createdAt)) : [];
    const events = stageIds.length ? await this.db.select().from(stageEvents).where(inArray(stageEvents.stageId, stageIds)).orderBy(asc(stageEvents.createdAt)) : [];
    const ovr = stageIds.length ? await this.db.select().from(overrides).where(inArray(overrides.stageId, stageIds)) : [];
    return { revisions: revs, stages, votes, events, overrides: ovr };
  }

  async getStage(p: Principal, stageId: string) {
    const [stage] = await this.db.select().from(approvalStages).where(eq(approvalStages.id, stageId));
    if (!stage) throw notFound('Stage');
    const h = await this.history(p, stage.batchId);
    const candidates = await this.db
      .select()
      .from(revisionCandidates)
      .where(and(eq(revisionCandidates.batchId, stage.batchId), eq(revisionCandidates.revisionNo, stage.revisionNo)));
    return { stage, revision: h.revisions.find((r) => r.revisionNo === stage.revisionNo), candidates, votes: h.votes.filter((v) => v.stageId === stageId) };
  }

  // ---------------------------------------------------------------- delegation

  async createDelegation(p: Principal, input: { delegateId: string; startsAt?: string; endsAt: string }) {
    if (p.role !== 'DISTRICT_OFFICER' || !p.districtId) throw forbidden('Only district officers delegate their queue');
    if (input.delegateId === p.sub) throw badRequest('SELF_DELEGATION', 'Cannot delegate to yourself');
    const [delegate] = await this.db.select().from(officers).where(eq(officers.userId, input.delegateId));
    if (!delegate || delegate.role !== 'DISTRICT_OFFICER' || !delegate.active) throw badRequest('INVALID_DELEGATE', 'Delegate must be an active district officer');
    const startsAt = input.startsAt ? new Date(input.startsAt) : new Date();
    const endsAt = new Date(input.endsAt);
    if (!(endsAt > startsAt)) throw badRequest('INVALID_WINDOW', 'endsAt must be after startsAt');
    if (endsAt.getTime() - startsAt.getTime() > 60 * 24 * 3600_000) throw badRequest('INVALID_WINDOW', 'A delegation can last at most 60 days');
    // "Starts now" uses the database clock: activity checks (`starts_at <= now()`) run in the
    // database, and an app-server clock running ahead would make a fresh delegation look future.
    const [d] = await this.db
      .insert(delegations)
      .values({ delegatorId: p.sub, delegateId: input.delegateId, districtId: p.districtId, startsAt: input.startsAt ? startsAt : sql`now()`, endsAt })
      .returning();
    return d!;
  }

  /** FOR UPDATE: serializes with in-flight votes that hold the delegation FOR SHARE. */
  async revokeDelegation(p: Principal, id: string) {
    return this.db.transaction(async (tx) => {
      const [d] = await tx.select().from(delegations).where(eq(delegations.id, id)).for('update');
      if (!d) throw notFound('Delegation');
      if (p.role !== 'STATE' && p.sub !== d.delegatorId) throw forbidden('Only the delegator or the state office can revoke');
      if (d.revokedAt) return d;
      const [u] = await tx.update(delegations).set({ revokedAt: sql`now()`, revokedBy: p.sub }).where(eq(delegations.id, id)).returning();
      return u!;
    });
  }

  async listDelegations(p: Principal) {
    if (p.role === 'STATE') return this.db.select().from(delegations).orderBy(desc(delegations.createdAt)).limit(200);
    return this.db
      .select()
      .from(delegations)
      .where(sql`${delegations.delegatorId} = ${p.sub} OR ${delegations.delegateId} = ${p.sub}`)
      .orderBy(desc(delegations.createdAt));
  }

  async listOfficers(p: Principal) {
    if (p.role === 'CANDIDATE' || p.role === 'CENTRE') throw forbidden();
    return this.db.select({ userId: officers.userId, name: officers.name, districtId: officers.districtId }).from(officers).where(and(eq(officers.role, 'DISTRICT_OFFICER'), eq(officers.active, true)));
  }

  // ---------------------------------------------------------------- SLA

  /**
   * M-9: handles one overdue stage per transaction (SKIP LOCKED, safe on any number of replicas).
   * Reassign to the assignee's delegate, else to the least-loaded available colleague, at most
   * `maxReassignments` times; then escalate to the state office. Returns the number handled.
   */
  async sweepOverdue(limit = 50): Promise<number> {
    let handled = 0;
    for (; handled < limit; handled++) {
      const did = await this.db.transaction(async (tx) => {
        const res = await tx.execute(sql`
          SELECT * FROM approval_stages
           WHERE status = 'OPEN' AND escalated_at IS NULL AND due_at < now()
           ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
        const row = res.rows[0] as Record<string, unknown> | undefined;
        if (!row) return false;
        const stage = { id: row.id as string, stageType: row.stage_type as StageType, districtId: row.district_id as string, assignedTo: row.assigned_to as string | null, reassignCount: Number(row.reassign_count), batchId: row.batch_id as string, revisionNo: Number(row.revision_no) };

        let target: string | null = null;
        if (stage.stageType === 'DISTRICT_REVIEW' && stage.reassignCount < this.config.maxReassignments) {
          const voted = await tx.select({ a: stageVotes.actualActorId, r: stageVotes.representedOfficerId }).from(stageVotes).where(eq(stageVotes.stageId, stage.id));
          const exclude = [...new Set([...voted.flatMap((v) => [v.a, v.r]), ...(stage.assignedTo ? [stage.assignedTo] : [])])];
          if (stage.assignedTo) {
            const dres = await tx.execute(sql`
              SELECT delegate_id FROM delegations
               WHERE delegator_id = ${stage.assignedTo} AND revoked_at IS NULL AND now() >= starts_at AND now() < ends_at
               ORDER BY created_at DESC LIMIT 1`);
            const delegate = dres.rows[0]?.delegate_id as string | undefined;
            if (delegate && !exclude.includes(delegate)) target = delegate;
          }
          target ??= await this.pickOfficer(tx, stage.districtId, exclude);
        }

        if (target) {
          await tx
            .update(approvalStages)
            .set({ assignedTo: target, reassignCount: sql`${approvalStages.reassignCount} + 1`, dueAt: sql`now() + make_interval(secs => ${this.config.slaMs[stage.stageType] / 1000})` })
            .where(eq(approvalStages.id, stage.id));
          await tx.insert(stageEvents).values({ stageId: stage.id, type: 'REASSIGNED', fromUser: stage.assignedTo, toUser: target, detail: 'SLA deadline passed' });
          await enqueue(
            tx,
            makeEvent(PRODUCER, { type: 'stage.reassigned', aggregateType: 'stage', aggregateId: stage.id, aggregateVersion: stage.reassignCount + 1, kind: 'trigger', actor: { system: 'sla-sweeper' }, payload: { stageId: stage.id, batchId: stage.batchId, revisionNo: stage.revisionNo, districtId: stage.districtId, from: stage.assignedTo, to: target } }),
          );
        } else {
          await tx.update(approvalStages).set({ escalatedAt: sql`now()` }).where(eq(approvalStages.id, stage.id));
          await tx.insert(stageEvents).values({ stageId: stage.id, type: 'ESCALATED', fromUser: stage.assignedTo, toUser: 'STATE', detail: 'No available officer before the deadline' });
          await enqueue(
            tx,
            makeEvent(PRODUCER, { type: 'stage.escalated', aggregateType: 'stage', aggregateId: stage.id, aggregateVersion: stage.reassignCount + 1, kind: 'trigger', actor: { system: 'sla-sweeper' }, payload: { stageId: stage.id, batchId: stage.batchId, revisionNo: stage.revisionNo, districtId: stage.districtId, stageType: stage.stageType } }),
          );
        }
        return true;
      });
      if (!did) break;
    }
    if (handled) this.onCommit();
    return handled;
  }
}

/** Postgres array literal for a text[] parameter (drizzle would otherwise expand JS arrays into a list). */
export function toPgArray(values: string[]): string {
  return `{${values.map((v) => `"${v.replace(/(["\\])/g, '\\$1')}"`).join(',')}}`;
}

