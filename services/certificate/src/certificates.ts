import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  type Db,
  type EventEnvelope,
  type Principal,
  type Tx,
  badRequest,
  conflict,
  enqueue,
  forbidden,
  hmacHex,
  makeEvent,
  newCertificateNumber,
  notFound,
  safeEqual,
} from '@skillpass/shared';
import { appendJournal, PRODUCER, snapshotOf } from './journal.js';
import { certificates, corrections, issuanceJobs, issuanceOutcomes } from './schema.js';

export interface BatchApproved {
  batchId: string;
  revisionNo: number;
  centreId: string;
  districtId: string;
  courseId: string;
  courseTitle: string;
  ruleVersionId: string;
  ruleVersion: number;
  candidates: { candidateId: string; name: string; qualified: boolean; override: { by: string; reason: string } | null }[];
}

type Certificate = typeof certificates.$inferSelect;
const NAME_RE = /^[\p{L}][\p{L} .'-]{1,99}$/u;

export class CertificateService {
  constructor(
    private readonly db: Db,
    private readonly downloadSecret: string,
    private readonly onCommit: () => void = () => undefined,
  ) {}

  /**
   * Batch approved → one PENDING certificate + issuance job per eligible candidate, in one
   * transaction. Idempotent: the issuance key `batch:<batch>:<candidate>` is unique, so a
   * redelivered event creates nothing new. Eligibility is re-checked here (defence in depth for
   * N-3): no certificate without `qualified` or a recorded override with a reason.
   */
  async onBatchApproved(tx: Tx, e: EventEnvelope<BatchApproved>) {
    const b = e.payload;
    for (const c of b.candidates) {
      const recordOutcome = (outcome: string, certificateId: string | null = null) =>
        tx
          .insert(issuanceOutcomes)
          .values({ batchId: b.batchId, candidateId: c.candidateId, revisionNo: b.revisionNo, centreId: b.centreId, districtId: b.districtId, outcome, certificateId })
          .onConflictDoNothing();

      const eligible = c.qualified || (c.override !== null && !!c.override.by && (c.override.reason ?? '').trim().length > 0);
      if (!eligible) {
        await recordOutcome('SKIPPED_NOT_QUALIFIED');
        continue;
      }
      const existing = await tx
        .select({ id: certificates.id, status: certificates.status, issuanceKey: certificates.issuanceKey })
        .from(certificates)
        .where(and(eq(certificates.candidateId, c.candidateId), eq(certificates.courseId, b.courseId), inArray(certificates.status, ['ACTIVE', 'PENDING'])));
      const issuanceKey = `batch:${b.batchId}:${c.candidateId}`;
      if (existing.some((x) => x.issuanceKey === issuanceKey)) continue; // already handled
      if (existing.some((x) => x.status === 'ACTIVE')) {
        await recordOutcome('SKIPPED_ALREADY_CERTIFIED', existing.find((x) => x.status === 'ACTIVE')!.id);
        continue;
      }
      // ON CONFLICT DO NOTHING covers every unique constraint: issuance key (duplicate event),
      // the one-pending-per-candidate-and-course index (concurrent batch), and the number.
      const inserted = await tx
        .insert(certificates)
        .values({
          number: newCertificateNumber(),
          issuanceKey,
          candidateId: c.candidateId,
          courseId: b.courseId,
          courseTitle: b.courseTitle,
          holderName: c.name,
          centreId: b.centreId,
          districtId: b.districtId,
          batchId: b.batchId,
          revisionNo: b.revisionNo,
          ruleVersionId: b.ruleVersionId,
          ruleVersion: b.ruleVersion,
          overrideBy: c.qualified ? null : c.override!.by,
          overrideReason: c.qualified ? null : c.override!.reason,
        })
        .onConflictDoNothing()
        .returning({ id: certificates.id });
      if (inserted.length === 0) {
        await recordOutcome('SKIPPED_IN_PROGRESS');
        continue;
      }
      await tx.insert(issuanceJobs).values({ certificateId: inserted[0]!.id });
      await recordOutcome('ISSUED', inserted[0]!.id);
    }
  }

  // ---------------------------------------------------------------- authorization

  private canSee(p: Principal, c: Pick<Certificate, 'centreId' | 'districtId' | 'candidateId'>) {
    switch (p.role) {
      case 'STATE':
      case 'QUALITY':
        return true;
      case 'CENTRE':
        return p.centreId === c.centreId;
      case 'DISTRICT_OFFICER':
        return p.districtId === c.districtId;
      case 'CANDIDATE':
        return p.candidateId === c.candidateId;
      default:
        return false;
    }
  }

  async get(p: Principal, id: string) {
    const [c] = await this.db.select().from(certificates).where(eq(certificates.id, id));
    if (!c || !this.canSee(p, c)) throw notFound('Certificate'); // never confirm existence across scopes
    return this.present(c);
  }

  private present(c: Certificate) {
    return {
      id: c.id,
      number: c.number,
      status: c.status,
      version: c.version,
      holderName: c.holderName,
      courseId: c.courseId,
      courseTitle: c.courseTitle,
      candidateId: c.candidateId,
      batchId: c.batchId,
      revisionNo: c.revisionNo,
      ruleVersion: c.ruleVersion,
      issuedAt: c.issuedAt,
      activatedAt: c.activatedAt,
      replacesId: c.replacesId,
      supersededById: c.supersededById,
      override: c.overrideBy ? { by: c.overrideBy, reason: c.overrideReason } : null,
      revoked: c.revokedBy ? { by: c.revokedBy, reason: c.revokedReason } : null,
    };
  }

  async listForBatch(p: Principal, batchId: string) {
    const outcomes = await this.db.select().from(issuanceOutcomes).where(eq(issuanceOutcomes.batchId, batchId));
    if (outcomes.length && !this.canSee(p, { ...outcomes[0]!, candidateId: '' })) throw notFound('Batch');
    if (p.role === 'CANDIDATE') throw forbidden();
    const certs = await this.db.select().from(certificates).where(eq(certificates.batchId, batchId));
    const jobs = certs.length
      ? await this.db.select().from(issuanceJobs).where(inArray(issuanceJobs.certificateId, certs.map((c) => c.id)))
      : [];
    const jobById = new Map(jobs.map((j) => [j.certificateId, j]));
    return {
      outcomes,
      certificates: certs.map((c) => ({ ...this.present(c), job: jobById.get(c.id) ? { status: jobById.get(c.id)!.status, attempts: jobById.get(c.id)!.attempts } : null })),
      summary: {
        issued: outcomes.filter((o) => o.outcome === 'ISSUED').length,
        active: certs.filter((c) => c.status === 'ACTIVE').length,
        pending: certs.filter((c) => c.status === 'PENDING').length,
        skipped: outcomes.filter((o) => o.outcome !== 'ISSUED').length,
      },
    };
  }

  async listMine(p: Principal) {
    if (p.role !== 'CANDIDATE' || !p.candidateId) throw forbidden();
    const rows = await this.db.select().from(certificates).where(eq(certificates.candidateId, p.candidateId)).orderBy(desc(certificates.issuedAt));
    return rows.filter((c) => c.status !== 'VOID').map((c) => this.present(c));
  }

  // ---------------------------------------------------------------- revocation

  /** Revoke (cancel). Terminal. Also voids any replacement still in flight. */
  async revoke(p: Principal, id: string, reason: string) {
    if (p.role !== 'STATE') throw forbidden('Only the state office can cancel certificates');
    if (!reason || reason.trim().length < 5) throw badRequest('REASON_REQUIRED', 'A reason is required');
    const out = await this.db.transaction(async (tx) => {
      const [c] = await tx.select().from(certificates).where(eq(certificates.id, id)).for('update');
      if (!c) throw notFound('Certificate');
      if (c.status !== 'ACTIVE') throw conflict('NOT_ACTIVE', `Certificate is ${c.status}`);
      const [revoked] = await tx
        .update(certificates)
        .set({ status: 'REVOKED', revokedBy: p.sub, revokedReason: reason.trim(), version: sql`${certificates.version} + 1` })
        .where(eq(certificates.id, id))
        .returning();
      const position = await appendJournal(tx, 'revoked', snapshotOf(revoked!), { userId: p.sub, role: p.role });
      // A pending replacement must never activate for a revoked certificate.
      const pending = await tx
        .update(certificates)
        .set({ status: 'VOID' })
        .where(and(eq(certificates.replacesId, id), eq(certificates.status, 'PENDING')))
        .returning({ id: certificates.id });
      if (pending.length) {
        await tx.update(issuanceJobs).set({ status: 'CANCELLED' }).where(inArray(issuanceJobs.certificateId, pending.map((x) => x.id)));
        await tx.update(corrections).set({ status: 'VOID' }).where(inArray(corrections.replacementCertificateId, pending.map((x) => x.id)));
      }
      await tx.update(corrections).set({ status: 'VOID', decisionReason: 'certificate revoked' }).where(and(eq(corrections.certificateId, id), eq(corrections.status, 'PENDING')));
      return { ...this.present(revoked!), journalPosition: position };
    });
    this.onCommit();
    return out;
  }

  // ---------------------------------------------------------------- corrections

  async requestCorrection(p: Principal, certificateId: string, input: { requestedName: string; reason: string }) {
    if (p.role !== 'CANDIDATE') throw forbidden();
    const name = input.requestedName.trim().replace(/\s+/g, ' ');
    if (!NAME_RE.test(name)) throw badRequest('INVALID_NAME', 'Name must be 2–100 letters, spaces, . \' -');
    const [c] = await this.db.select().from(certificates).where(eq(certificates.id, certificateId));
    if (!c || c.candidateId !== p.candidateId) throw notFound('Certificate');
    if (c.status !== 'ACTIVE') throw conflict('NOT_ACTIVE', `Certificate is ${c.status}`);
    if (name === c.holderName) throw badRequest('NO_CHANGE', 'The requested name is the same as the current one');
    const [row] = await this.db
      .insert(corrections)
      .values({ certificateId, candidateId: c.candidateId, currentName: c.holderName, requestedName: name, reason: input.reason.trim() })
      .onConflictDoNothing()
      .returning();
    if (!row) throw conflict('CORRECTION_PENDING', 'A correction request is already open for this certificate');
    return row;
  }

  async listCorrections(p: Principal, status?: string) {
    if (p.role === 'CANDIDATE') return this.db.select().from(corrections).where(eq(corrections.candidateId, p.candidateId ?? '')).orderBy(desc(corrections.createdAt));
    if (p.role !== 'STATE') throw forbidden();
    return this.db.select().from(corrections).where(status ? eq(corrections.status, status) : undefined).orderBy(desc(corrections.createdAt)).limit(500);
  }

  /**
   * Approving creates the replacement as PENDING (new number, `replaces_id`). It only becomes
   * ACTIVE, atomically with the old one becoming SUPERSEDED, once its PDF is stored (worker).
   */
  async decideCorrection(p: Principal, correctionId: string, input: { approve: boolean; reason: string }) {
    if (p.role !== 'STATE') throw forbidden('Only the state office decides corrections');
    if (!input.reason || input.reason.trim().length < 5) throw badRequest('REASON_REQUIRED', 'A reason is required');
    const out = await this.db.transaction(async (tx) => {
      const [corr] = await tx.select().from(corrections).where(eq(corrections.id, correctionId)).for('update');
      if (!corr) throw notFound('Correction');
      if (corr.status !== 'PENDING') throw conflict('ALREADY_DECIDED', `Correction is ${corr.status}`);
      if (!input.approve) {
        const [r] = await tx
          .update(corrections)
          .set({ status: 'REJECTED', decidedBy: p.sub, decidedAt: sql`now()`, decisionReason: input.reason.trim() })
          .where(eq(corrections.id, correctionId))
          .returning();
        return r!;
      }
      const [old] = await tx.select().from(certificates).where(eq(certificates.id, corr.certificateId)).for('update');
      if (!old || old.status !== 'ACTIVE') throw conflict('NOT_ACTIVE', `Certificate is ${old?.status}`);
      const inserted = await tx
        .insert(certificates)
        .values({
          number: newCertificateNumber(),
          issuanceKey: `correction:${corr.id}`,
          candidateId: old.candidateId,
          courseId: old.courseId,
          courseTitle: old.courseTitle,
          holderName: corr.requestedName,
          centreId: old.centreId,
          districtId: old.districtId,
          batchId: old.batchId,
          revisionNo: old.revisionNo,
          ruleVersionId: old.ruleVersionId,
          ruleVersion: old.ruleVersion,
          overrideBy: old.overrideBy,
          overrideReason: old.overrideReason,
          replacesId: old.id,
        })
        .onConflictDoNothing()
        .returning();
      // T-9: the one-PENDING-per-candidate-and-course index rejects a concurrent replacement.
      if (inserted.length === 0) throw conflict('REPLACEMENT_IN_PROGRESS', 'Another replacement for this certificate is already in progress');
      await tx.insert(issuanceJobs).values({ certificateId: inserted[0]!.id });
      const [r] = await tx
        .update(corrections)
        .set({ status: 'APPROVED', decidedBy: p.sub, decidedAt: sql`now()`, decisionReason: input.reason.trim(), replacementCertificateId: inserted[0]!.id })
        .where(eq(corrections.id, correctionId))
        .returning();
      await enqueue(
        tx,
        makeEvent(PRODUCER, { type: 'correction.decided', aggregateType: 'correction', aggregateId: corr.id, aggregateVersion: 2, kind: 'snapshot', actor: { userId: p.sub, role: p.role }, payload: { correctionId: corr.id, certificateId: old.id, candidateId: old.candidateId, status: 'APPROVED', replacementCertificateId: inserted[0]!.id } }),
      );
      return r!;
    });
    this.onCommit();
    return out;
  }

  // ---------------------------------------------------------------- downloads

  /** Short-lived, HMAC-signed link. Issued only after the same authorization as viewing. */
  async downloadLink(p: Principal, id: string, ttlSeconds = 300) {
    const [c] = await this.db.select().from(certificates).where(eq(certificates.id, id));
    if (!c || !this.canSee(p, c)) throw notFound('Certificate');
    if (!c.pdfKey || (c.status !== 'ACTIVE' && c.status !== 'SUPERSEDED' && c.status !== 'REVOKED')) throw conflict('NOT_READY', 'The certificate PDF is not ready yet');
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const sig = hmacHex(this.downloadSecret, `${c.id}.${exp}`);
    return { token: Buffer.from(`${c.id}.${exp}.${sig}`).toString('base64url'), expiresAt: new Date(exp * 1000).toISOString() };
  }

  async resolveDownload(token: string): Promise<{ key: string; number: string }> {
    let decoded: string;
    try {
      decoded = Buffer.from(token, 'base64url').toString('utf8');
    } catch {
      throw notFound('Download');
    }
    const [id, expStr, sig] = decoded.split('.');
    if (!id || !expStr || !sig || !/^[0-9a-f-]{36}$/.test(id)) throw notFound('Download');
    if (!safeEqual(sig, hmacHex(this.downloadSecret, `${id}.${expStr}`))) throw notFound('Download');
    if (Number(expStr) < Date.now() / 1000) throw forbidden('This download link has expired');
    const [c] = await this.db.select({ key: certificates.pdfKey, number: certificates.number }).from(certificates).where(eq(certificates.id, id));
    if (!c?.key) throw notFound('Download');
    return { key: c.key, number: c.number };
  }

  /**
   * Registry truth for public numbers. PENDING and VOID certificates are not public, so they are
   * reported as NOT_FOUND exactly as verification would.
   */
  async registryStatus(numbers: string[]) {
    const rows = await this.db.execute(sql`
      SELECT c.number, c.status, c.version, c.holder_name, c.course_title, c.issued_at, s.number AS superseded_by_number
        FROM certificates c LEFT JOIN certificates s ON s.id = c.superseded_by_id
       WHERE c.number IN (${sql.join(numbers.map((n) => sql`${n}`), sql`, `)}) AND c.status IN ('ACTIVE', 'REVOKED', 'SUPERSEDED')`);
    return rows.rows.map((r) => ({
      number: r.number as string,
      status: r.status as string,
      version: Number(r.version),
      holderName: r.holder_name as string,
      courseTitle: r.course_title as string,
      issuedAt: new Date(r.issued_at as string).toISOString(),
      replacedByNumber: (r.superseded_by_number as string | null) ?? null,
    }));
  }

  // ---------------------------------------------------------------- ops

  async stuck() {
    const res = await this.db.execute(sql`
      SELECT j.certificate_id, j.status, j.attempts, j.last_error, j.created_at, c.number, c.batch_id
        FROM issuance_jobs j JOIN certificates c ON c.id = j.certificate_id
       WHERE j.status = 'FAILED' OR (j.status = 'PENDING' AND j.created_at < now() - interval '10 minutes')
       ORDER BY j.created_at`);
    return res.rows;
  }
}
