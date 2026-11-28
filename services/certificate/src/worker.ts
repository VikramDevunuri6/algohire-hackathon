import { and, eq, sql } from 'drizzle-orm';
import { type Db, FaultInjector, InjectedFault, type Logger, noFaults } from '@skillpass/shared';
import { appendJournal, snapshotOf } from './journal.js';
import { renderCertificatePdf } from './pdf.js';
import { certificates, corrections, issuanceJobs } from './schema.js';
import type { ObjectStore } from './storage.js';

export interface Lease {
  certificateId: string;
  leaseToken: number;
}

export class StaleLeaseError extends Error {
  constructor(certificateId: string) {
    super(`lease for ${certificateId} was lost to another worker; result discarded`);
  }
}

export interface WorkerOptions {
  workerId: string;
  leaseMs?: number;
  batchSize?: number;
  maxAttempts?: number;
  pollMs?: number;
  verifyBaseUrl: string;
  faults?: FaultInjector;
  onCommit?: () => void;
  /** Test-only pause between storing the PDF and committing (0 in normal operation). */
  testDelayMs?: number;
}

/**
 * Turns PENDING certificates into ACTIVE ones (PDF stored + lifecycle committed).
 *
 * Crash safety:
 *  - claim: lease with an expiry and a fencing token (incremented on every claim);
 *  - the PDF is deterministic and stored at `certificates/<id>.pdf`, so redoing it is harmless;
 *  - the commit is fenced: it only succeeds if our token is still the current one. A worker whose
 *    lease expired (and was reclaimed) cannot commit a stale result.
 *  - certificate state, job state, journal entry and outbox event commit in one transaction.
 */
export class IssuanceWorker {
  private stopped = true;
  private loopDone?: Promise<void>;
  private wake?: () => void;
  readonly faults: FaultInjector;

  constructor(
    private readonly db: Db,
    private readonly store: ObjectStore,
    private readonly log: Logger,
    private readonly o: WorkerOptions,
  ) {
    this.faults = o.faults ?? noFaults;
  }

  get leaseMs() {
    return this.o.leaseMs ?? 60_000;
  }

  async claim(limit = this.o.batchSize ?? 10): Promise<Lease[]> {
    const res = await this.db.execute(sql`
      UPDATE issuance_jobs j
         SET lease_token = j.lease_token + 1,
             lease_owner = ${this.o.workerId},
             lease_expires_at = now() + make_interval(secs => ${this.leaseMs / 1000})
       WHERE j.certificate_id IN (
               SELECT certificate_id FROM issuance_jobs
                WHERE status = 'PENDING' AND (lease_expires_at IS NULL OR lease_expires_at < now())
                ORDER BY created_at
                LIMIT ${limit}
                FOR UPDATE SKIP LOCKED)
      RETURNING j.certificate_id, j.lease_token`);
    return res.rows.map((r) => ({ certificateId: r.certificate_id as string, leaseToken: Number(r.lease_token) }));
  }

  /** Renders + uploads + commits one job. Throws InjectedFault to simulate a crash at that point. */
  async process(lease: Lease): Promise<'activated' | 'voided' | 'skipped'> {
    await this.faults.hit('worker:after-claim');
    const [cert] = await this.db.select().from(certificates).where(eq(certificates.id, lease.certificateId));
    if (!cert) throw new Error(`certificate ${lease.certificateId} missing`);
    let replacesNumber: string | null = null;
    if (cert.replacesId) {
      const [old] = await this.db.select({ number: certificates.number }).from(certificates).where(eq(certificates.id, cert.replacesId));
      replacesNumber = old?.number ?? null;
    }
    const key = `certificates/${cert.id}.pdf`;
    if (cert.status === 'PENDING') {
      const pdf = await renderCertificatePdf(
        { number: cert.number, holderName: cert.holderName, courseTitle: cert.courseTitle, issuedAt: cert.issuedAt, ruleVersion: cert.ruleVersion, replacesNumber },
        this.o.verifyBaseUrl,
      );
      await this.store.put(key, pdf, 'application/pdf');
      await this.faults.hit('worker:after-upload');
      if (this.o.testDelayMs) await new Promise((r) => setTimeout(r, this.o.testDelayMs));
    }
    return this.commit(lease, key);
  }

  private async commit(lease: Lease, key: string): Promise<'activated' | 'voided' | 'skipped'> {
    const outcome = await this.db.transaction(async (tx) => {
      // Fencing: only the current lease holder may complete the job.
      const fenced = await tx
        .update(issuanceJobs)
        .set({ status: 'DONE', completedAt: sql`now()`, leaseExpiresAt: null })
        .where(and(eq(issuanceJobs.certificateId, lease.certificateId), eq(issuanceJobs.leaseToken, lease.leaseToken), eq(issuanceJobs.status, 'PENDING')))
        .returning();
      if (fenced.length === 0) throw new StaleLeaseError(lease.certificateId);

      const [cert] = await tx.select().from(certificates).where(eq(certificates.id, lease.certificateId)).for('update');
      if (!cert || cert.status !== 'PENDING') return 'skipped' as const; // e.g. voided meanwhile

      const actor = { system: `issuance-worker:${this.o.workerId}` };
      let replaces: { certificateId: string; number: string } | null = null;
      if (cert.replacesId) {
        // Replacement: retire the old certificate *first* (partial unique index on ACTIVE), in
        // the same transaction, so the two are never both valid.
        const [old] = await tx.select().from(certificates).where(eq(certificates.id, cert.replacesId)).for('update');
        if (!old || old.status !== 'ACTIVE') {
          await tx.update(certificates).set({ status: 'VOID' }).where(eq(certificates.id, cert.id));
          await tx.update(corrections).set({ status: 'VOID' }).where(eq(corrections.replacementCertificateId, cert.id));
          return 'voided' as const;
        }
        const [retired] = await tx
          .update(certificates)
          .set({ status: 'SUPERSEDED', supersededById: cert.id, version: sql`${certificates.version} + 1` })
          .where(eq(certificates.id, old.id))
          .returning();
        await appendJournal(tx, 'superseded', snapshotOf(retired!, { supersededBy: { certificateId: cert.id, number: cert.number } }), actor);
        replaces = { certificateId: old.id, number: old.number };
      }
      const [active] = await tx
        .update(certificates)
        .set({ status: 'ACTIVE', activatedAt: sql`now()`, pdfKey: key, version: sql`${certificates.version} + 1` })
        .where(eq(certificates.id, cert.id))
        .returning();
      await appendJournal(tx, 'activated', snapshotOf(active!, { replaces }), actor);
      if (cert.replacesId) await tx.update(corrections).set({ status: 'COMPLETED' }).where(eq(corrections.replacementCertificateId, cert.id));
      await this.faults.hit('worker:before-commit'); // a throw here rolls everything back
      return 'activated' as const;
    });
    this.o.onCommit?.();
    return outcome;
  }

  /** Records a failure and backs off; after maxAttempts the job is FAILED (visible on /stuck). */
  private async fail(lease: Lease, err: unknown) {
    const max = this.o.maxAttempts ?? 8;
    await this.db.execute(sql`
      UPDATE issuance_jobs
         SET attempts = attempts + 1,
             last_error = ${String(err).slice(0, 500)},
             status = CASE WHEN attempts + 1 >= ${max} THEN 'FAILED' ELSE status END,
             lease_expires_at = now() + make_interval(secs => least(300, power(2, attempts + 1)))
       WHERE certificate_id = ${lease.certificateId} AND lease_token = ${lease.leaseToken} AND status = 'PENDING'`);
  }

  /** One claim-and-process round. Returns how many jobs it handled. */
  async runOnce(): Promise<number> {
    const leases = await this.claim();
    for (const lease of leases) {
      try {
        await this.process(lease);
      } catch (err) {
        if (err instanceof InjectedFault) throw err; // tests: simulate the process dying here
        if (err instanceof StaleLeaseError) {
          this.log.warn({ certificateId: lease.certificateId }, err.message);
          continue;
        }
        this.log.error({ err: String(err), certificateId: lease.certificateId }, 'issuance failed; will retry');
        await this.fail(lease, err).catch(() => undefined);
      }
    }
    return leases.length;
  }

  start(): void {
    this.stopped = false;
    this.loopDone = (async () => {
      while (!this.stopped) {
        let n = 0;
        try {
          n = await this.runOnce();
        } catch (err) {
          this.log.error({ err: String(err) }, 'issuance loop error');
        }
        if (n === 0 && !this.stopped) {
          await new Promise<void>((r) => {
            this.wake = r;
            setTimeout(r, this.o.pollMs ?? 500);
          });
        }
      }
    })();
  }

  kick(): void {
    this.wake?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    await this.loopDone;
  }
}
