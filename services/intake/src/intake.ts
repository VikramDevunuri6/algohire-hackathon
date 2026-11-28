import { and, asc, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import {
  AppError,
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
} from '@skillpass/shared';
import { parseCandidateCsv } from './csv.js';
import { evaluate, ruleSetSchema, type RuleSet } from './rules.js';
import {
  batches,
  batchRevisions,
  candidates,
  certifiedCandidates,
  courses,
  evaluations,
  revisionRows,
  ruleVersions,
} from './schema.js';

export const PRODUCER = 'intake';

export interface RevisionSubmittedPayload {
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

export interface WorkflowStatusPayload {
  batchId: string;
  revisionNo: number;
  status: 'IN_REVIEW' | 'RETURNED' | 'REJECTED' | 'APPROVED';
  stage: string | null;
  reason: string | null;
  version: number;
}

const actorOf = (p: Principal) => ({ userId: p.sub, role: p.role });

export class IntakeService {
  constructor(
    private readonly db: Db,
    private readonly pepper: string,
    private readonly onCommit: () => void = () => undefined,
  ) {}

  // ------------------------------------------------------------------ courses & rules

  async createCourse(p: Principal, input: { code: string; title: string; rules: unknown; note?: string }) {
    const rules = ruleSetSchema.parse(input.rules);
    return this.db.transaction(async (tx) => {
      const [course] = await tx.insert(courses).values({ code: input.code, title: input.title }).onConflictDoNothing().returning();
      if (!course) throw conflict('COURSE_EXISTS', `Course ${input.code} already exists`);
      const [rv] = await tx
        .insert(ruleVersions)
        .values({ courseId: course.id, version: 1, rules, note: input.note ?? 'initial rules', createdBy: p.sub })
        .returning();
      return { ...course, ruleVersion: rv };
    });
  }

  async listCourses() {
    const rows = await this.db.execute(sql`
      SELECT c.id, c.code, c.title, rv.id AS rule_version_id, rv.version AS rule_version, rv.rules
        FROM courses c
        JOIN LATERAL (SELECT * FROM rule_versions r WHERE r.course_id = c.id ORDER BY version DESC LIMIT 1) rv ON true
       ORDER BY c.code`);
    return rows.rows;
  }

  async listRuleVersions(courseId: string) {
    return this.db.select().from(ruleVersions).where(eq(ruleVersions.courseId, courseId)).orderBy(desc(ruleVersions.version));
  }

  /** New immutable version. The course row lock serializes concurrent edits; the unique key is the backstop. */
  async addRuleVersion(p: Principal, courseId: string, input: { rules: unknown; note?: string }) {
    const rules = ruleSetSchema.parse(input.rules);
    return this.db.transaction(async (tx) => {
      const locked = await tx.execute(sql`SELECT id FROM courses WHERE id = ${courseId} FOR UPDATE`);
      if (locked.rows.length === 0) throw notFound('Course');
      const res = await tx.execute(sql`SELECT coalesce(max(version), 0) + 1 AS next FROM rule_versions WHERE course_id = ${courseId}`);
      const next = Number((res.rows[0] as { next: number }).next);
      const [rv] = await tx.insert(ruleVersions).values({ courseId, version: Number(next), rules, note: input.note, createdBy: p.sub }).returning();
      return rv!;
    });
  }

  private async latestRules(tx: Db | Tx, courseId: string) {
    const [rv] = await tx.select().from(ruleVersions).where(eq(ruleVersions.courseId, courseId)).orderBy(desc(ruleVersions.version)).limit(1);
    if (!rv) throw notFound('Rule version');
    return { ...rv, rules: rv.rules as RuleSet };
  }

  // ------------------------------------------------------------------ batches

  private assertCanSee(p: Principal, b: { centreId: string; districtId: string }) {
    if (p.role === 'STATE' || p.role === 'QUALITY') return;
    if (p.role === 'CENTRE' && p.centreId === b.centreId) return;
    if (p.role === 'DISTRICT_OFFICER' && p.districtId === b.districtId) return;
    throw notFound('Batch'); // do not reveal existence across scopes
  }

  private assertOwner(p: Principal, b: { centreId: string }) {
    if (p.role !== 'CENTRE' || p.centreId !== b.centreId) throw forbidden('Only the owning centre can change this batch');
  }

  async createBatch(p: Principal, input: { courseId: string; title: string }) {
    if (p.role !== 'CENTRE' || !p.centreId || !p.districtId) throw forbidden('Only training centres create batches');
    const [course] = await this.db.select().from(courses).where(eq(courses.id, input.courseId));
    if (!course) throw notFound('Course');
    return this.db.transaction(async (tx) => {
      const [batch] = await tx
        .insert(batches)
        .values({ centreId: p.centreId!, districtId: p.districtId!, courseId: input.courseId, title: input.title, createdBy: p.sub })
        .returning();
      await tx.insert(batchRevisions).values({ batchId: batch!.id, revisionNo: 1 });
      return batch!;
    });
  }

  async listBatches(p: Principal) {
    const where =
      p.role === 'CENTRE' ? eq(batches.centreId, p.centreId ?? '-') : p.role === 'DISTRICT_OFFICER' ? eq(batches.districtId, p.districtId ?? '-') : undefined;
    if (p.role === 'CANDIDATE') throw forbidden();
    return this.db
      .select({ ...getTableColumns(batches), courseCode: courses.code, courseTitle: courses.title })
      .from(batches)
      .innerJoin(courses, eq(courses.id, batches.courseId))
      .where(where)
      .orderBy(desc(batches.createdAt))
      .limit(500);
  }

  private async loadBatch(tx: Db | Tx, batchId: string, lock = false) {
    const q = tx.select().from(batches).where(eq(batches.id, batchId));
    const [b] = lock ? await q.for('update') : await q;
    if (!b) throw notFound('Batch');
    return b;
  }

  private async loadRevision(tx: Db | Tx, batchId: string, revisionNo: number) {
    const [r] = await tx
      .select()
      .from(batchRevisions)
      .where(and(eq(batchRevisions.batchId, batchId), eq(batchRevisions.revisionNo, revisionNo)));
    if (!r) throw notFound('Revision');
    return r;
  }

  /**
   * M-1: the whole file is validated first. Any error → 422 with every row/field problem and
   * nothing written. Otherwise rows are saved in one transaction.
   */
  async uploadCandidates(p: Principal, batchId: string, csvText: string) {
    const batch = await this.loadBatch(this.db, batchId);
    this.assertCanSee(p, batch);
    this.assertOwner(p, batch);
    const { rules } = await this.latestRules(this.db, batch.courseId);
    const { rows, errors } = parseCandidateCsv(csvText, rules, this.pepper);
    if (errors.length) throw new AppError(422, 'INVALID_ROWS', `${errors.length} problem(s) found; nothing was saved`, { errors });

    const result = await this.db.transaction(async (tx) => {
      const locked = await this.loadBatch(tx, batchId, true);
      const rev = await this.loadRevision(tx, batchId, locked.currentRevision);
      if (rev.status !== 'DRAFT') throw conflict('REVISION_NOT_EDITABLE', `Revision ${rev.revisionNo} is ${rev.status}; only a DRAFT can be changed`);

      // Upsert into the stable candidate registry. Only rows that actually changed are returned,
      // and only those emit a snapshot event.
      const changed = await tx
        .insert(candidates)
        .values(rows.map((r) => ({ identityKey: r.identityKey, idType: r.idType, name: r.name, phone: r.phone, dateOfBirth: r.dateOfBirth })))
        .onConflictDoUpdate({
          target: candidates.identityKey,
          set: { phone: sql`excluded.phone`, name: sql`excluded.name`, dateOfBirth: sql`excluded.date_of_birth`, version: sql`${candidates.version} + 1`, updatedAt: sql`now()` },
          setWhere: sql`${candidates.phone} <> excluded.phone OR ${candidates.name} <> excluded.name OR ${candidates.dateOfBirth} <> excluded.date_of_birth`,
        })
        .returning();
      const all = await tx
        .select({ id: candidates.id, identityKey: candidates.identityKey })
        .from(candidates)
        .where(inArray(candidates.identityKey, rows.map((r) => r.identityKey)));
      const idByKey = new Map(all.map((c) => [c.identityKey, c.id]));

      await tx.delete(revisionRows).where(and(eq(revisionRows.batchId, batchId), eq(revisionRows.revisionNo, rev.revisionNo)));
      await tx.insert(revisionRows).values(
        rows.map((r) => ({
          batchId,
          revisionNo: rev.revisionNo,
          rowNo: r.rowNo,
          candidateId: idByKey.get(r.identityKey)!,
          name: r.name,
          attendancePct: r.attendancePct,
          marks: r.marks,
        })),
      );
      await enqueue(
        tx,
        ...changed.map((c) =>
          makeEvent(PRODUCER, {
            type: 'candidate.upserted',
            aggregateType: 'candidate',
            aggregateId: c.id,
            aggregateVersion: c.version,
            kind: 'snapshot',
            actor: actorOf(p),
            payload: { candidateId: c.id, name: c.name, phone: c.phone, dateOfBirth: c.dateOfBirth, version: c.version },
          }),
        ),
      );
      await tx.update(batches).set({ updatedAt: sql`now()` }).where(eq(batches.id, batchId));
      return { saved: rows.length, revisionNo: rev.revisionNo };
    });
    this.onCommit();
    return result;
  }

  async getBatch(p: Principal, batchId: string) {
    const batch = await this.loadBatch(this.db, batchId);
    this.assertCanSee(p, batch);
    const revisions = await this.db.select().from(batchRevisions).where(eq(batchRevisions.batchId, batchId)).orderBy(asc(batchRevisions.revisionNo));
    const current = revisions.find((r) => r.revisionNo === batch.currentRevision)!;
    const rows = await this.db
      .select()
      .from(revisionRows)
      .where(and(eq(revisionRows.batchId, batchId), eq(revisionRows.revisionNo, current.revisionNo)))
      .orderBy(asc(revisionRows.rowNo));

    let ruleVersion: { id: string; version: number; rules: RuleSet };
    let evals: Map<string, { qualified: boolean; reasons: unknown }>;
    if (current.ruleVersionId) {
      // Submitted: show the stored decision and the rule version it was judged by.
      const [rv] = await this.db.select().from(ruleVersions).where(eq(ruleVersions.id, current.ruleVersionId));
      ruleVersion = { id: rv!.id, version: rv!.version, rules: rv!.rules as RuleSet };
      const stored = await this.db
        .select()
        .from(evaluations)
        .where(and(eq(evaluations.batchId, batchId), eq(evaluations.revisionNo, current.revisionNo)));
      evals = new Map(stored.map((e) => [e.candidateId, { qualified: e.qualified, reasons: e.reasons }]));
    } else {
      // Draft: preview against the current rules (not stored; the version is pinned at submission).
      const rv = await this.latestRules(this.db, batch.courseId);
      ruleVersion = { id: rv.id, version: rv.version, rules: rv.rules };
      evals = new Map(rows.map((r) => [r.candidateId, evaluate(rv.rules, { attendancePct: r.attendancePct, marks: r.marks as Record<string, number | null> })]));
    }
    const already = rows.length
      ? await this.db
          .select({ candidateId: certifiedCandidates.candidateId })
          .from(certifiedCandidates)
          .where(and(inArray(certifiedCandidates.candidateId, rows.map((r) => r.candidateId)), eq(certifiedCandidates.courseId, batch.courseId), eq(certifiedCandidates.status, 'ACTIVE')))
      : [];
    const certified = new Set(already.map((a) => a.candidateId));
    const [course] = await this.db.select({ code: courses.code, title: courses.title }).from(courses).where(eq(courses.id, batch.courseId));
    return {
      batch: { ...batch, courseCode: course?.code, courseTitle: course?.title },
      revisions,
      current: {
        ...current,
        ruleVersion: { id: ruleVersion.id, version: ruleVersion.version, rules: ruleVersion.rules },
        preview: !current.ruleVersionId,
        candidates: rows.map((r) => ({
          rowNo: r.rowNo,
          candidateId: r.candidateId,
          name: r.name,
          attendancePct: r.attendancePct,
          marks: r.marks,
          ...evals.get(r.candidateId),
          alreadyCertified: certified.has(r.candidateId),
        })),
      },
    };
  }

  /**
   * Submission freezes the revision: pins the rule version in force *now*, stores every
   * evaluation with its reasons, and emits `revision.submitted` (outbox, same transaction).
   */
  async submit(p: Principal, batchId: string) {
    const out = await this.db.transaction(async (tx) => {
      const batch = await this.loadBatch(tx, batchId, true);
      this.assertCanSee(p, batch);
      this.assertOwner(p, batch);
      const rev = await this.loadRevision(tx, batchId, batch.currentRevision);
      if (rev.status !== 'DRAFT') throw conflict('ALREADY_SUBMITTED', `Revision ${rev.revisionNo} is ${rev.status}`);
      const rows = await tx
        .select()
        .from(revisionRows)
        .where(and(eq(revisionRows.batchId, batchId), eq(revisionRows.revisionNo, rev.revisionNo)))
        .orderBy(asc(revisionRows.rowNo));
      if (rows.length === 0) throw badRequest('EMPTY_BATCH', 'Upload candidates before submitting');
      const rv = await this.latestRules(tx, batch.courseId);
      const [course] = await tx.select().from(courses).where(eq(courses.id, batch.courseId));
      const evaluated = rows.map((r) => ({ row: r, ev: evaluate(rv.rules, { attendancePct: r.attendancePct, marks: r.marks as Record<string, number | null> }) }));
      await tx.insert(evaluations).values(
        evaluated.map(({ row, ev }) => ({ batchId, revisionNo: rev.revisionNo, candidateId: row.candidateId, ruleVersionId: rv.id, qualified: ev.qualified, reasons: ev.reasons })),
      );
      await tx
        .update(batchRevisions)
        .set({ status: 'SUBMITTED', stage: 'DISTRICT_REVIEW', ruleVersionId: rv.id, submittedAt: sql`now()`, submittedBy: p.sub })
        .where(and(eq(batchRevisions.batchId, batchId), eq(batchRevisions.revisionNo, rev.revisionNo)));
      await tx.update(batches).set({ status: 'IN_REVIEW', updatedAt: sql`now()` }).where(eq(batches.id, batchId));
      const payload: RevisionSubmittedPayload = {
        batchId,
        revisionNo: rev.revisionNo,
        centreId: batch.centreId,
        districtId: batch.districtId,
        courseId: batch.courseId,
        courseTitle: course!.title,
        ruleVersionId: rv.id,
        ruleVersion: rv.version,
        submittedBy: p.sub,
        candidates: evaluated.map(({ row, ev }) => ({ candidateId: row.candidateId, name: row.name, qualified: ev.qualified, reasons: ev.reasons })),
      };
      await enqueue(
        tx,
        makeEvent(PRODUCER, {
          type: 'revision.submitted',
          aggregateType: 'batch',
          aggregateId: batchId,
          aggregateVersion: rev.revisionNo,
          kind: 'trigger',
          actor: actorOf(p),
          payload,
        }),
      );
      return { batchId, revisionNo: rev.revisionNo, ruleVersion: rv.version, qualified: evaluated.filter((e) => e.ev.qualified).length, total: rows.length };
    });
    this.onCommit();
    return out;
  }

  /** After a send-back: copy revision n into a new editable revision n+1. Revision n is untouched. */
  async createRevision(p: Principal, batchId: string) {
    return this.db.transaction(async (tx) => {
      const batch = await this.loadBatch(tx, batchId, true);
      this.assertCanSee(p, batch);
      this.assertOwner(p, batch);
      const rev = await this.loadRevision(tx, batchId, batch.currentRevision);
      if (rev.status !== 'RETURNED') throw conflict('NOT_RETURNED', `Revision ${rev.revisionNo} is ${rev.status}; a new revision is only possible after a send-back`);
      const next = rev.revisionNo + 1;
      await tx.insert(batchRevisions).values({ batchId, revisionNo: next });
      await tx.execute(sql`
        INSERT INTO revision_rows (batch_id, revision_no, row_no, candidate_id, name, attendance_pct, marks)
        SELECT batch_id, ${next}, row_no, candidate_id, name, attendance_pct, marks
          FROM revision_rows WHERE batch_id = ${batchId} AND revision_no = ${rev.revisionNo}`);
      await tx.update(batches).set({ currentRevision: next, status: 'DRAFT', updatedAt: sql`now()` }).where(eq(batches.id, batchId));
      return { batchId, revisionNo: next };
    });
  }

  // ------------------------------------------------------------------ consumers

  /** Snapshot event: apply only if newer than what we have (duplicates and stale ones are skipped). */
  async applyWorkflowStatus(tx: Tx, e: EventEnvelope<WorkflowStatusPayload>) {
    const s = e.payload;
    const updated = await tx
      .update(batchRevisions)
      .set({ status: s.status === 'IN_REVIEW' ? 'SUBMITTED' : s.status, stage: s.stage, decisionReason: s.reason, statusVersion: s.version })
      .where(and(eq(batchRevisions.batchId, s.batchId), eq(batchRevisions.revisionNo, s.revisionNo), sql`${batchRevisions.statusVersion} < ${s.version}`))
      .returning();
    if (updated.length) {
      await tx
        .update(batches)
        .set({ status: s.status, updatedAt: sql`now()` })
        .where(and(eq(batches.id, s.batchId), eq(batches.currentRevision, s.revisionNo)));
    }
  }

  async applyCertificateJournal(tx: Tx, e: EventEnvelope<{ certificateId: string; candidateId?: string; courseId?: string; status: string; version: number }>) {
    const p = e.payload;
    if (p.candidateId && p.courseId) {
      await tx
        .insert(certifiedCandidates)
        .values({ certificateId: p.certificateId, candidateId: p.candidateId, courseId: p.courseId, status: p.status, version: p.version })
        .onConflictDoUpdate({
          target: certifiedCandidates.certificateId,
          set: { status: p.status, version: p.version },
          setWhere: sql`${certifiedCandidates.version} < ${p.version}`,
        });
    } else {
      await tx
        .update(certifiedCandidates)
        .set({ status: p.status, version: p.version })
        .where(and(eq(certifiedCandidates.certificateId, p.certificateId), sql`${certifiedCandidates.version} < ${p.version}`));
    }
  }
}
