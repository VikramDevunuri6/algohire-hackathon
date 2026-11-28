import { sql } from 'drizzle-orm';
import { bigint, check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
export { outbox, inbox, deadLetters } from '@skillpass/shared';

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * The certificate registry: the single authority on certificate state.
 *   PENDING    number reserved, PDF not yet stored; never public
 *   ACTIVE     the only state reported VALID
 *   REVOKED    cancelled by the state office (terminal)
 *   SUPERSEDED replaced by a corrected certificate (terminal, superseded_by_id set)
 *   VOID       issuance abandoned (terminal, never public)
 */
export const certificates = pgTable(
  'certificates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    number: text('number').notNull().unique(),
    /** Idempotency key of the act that created it: `batch:<batchId>:<candidateId>` or `correction:<id>`. */
    issuanceKey: text('issuance_key').notNull().unique(),
    candidateId: uuid('candidate_id').notNull(),
    courseId: uuid('course_id').notNull(),
    courseTitle: text('course_title').notNull(),
    holderName: text('holder_name').notNull(),
    centreId: text('centre_id').notNull(),
    districtId: text('district_id').notNull(),
    batchId: uuid('batch_id').notNull(),
    revisionNo: integer('revision_no').notNull(),
    ruleVersionId: uuid('rule_version_id').notNull(),
    ruleVersion: integer('rule_version').notNull(),
    status: text('status').notNull().default('PENDING'),
    /** Lifecycle version: incremented by every journal entry for this certificate. */
    version: integer('version').notNull().default(0),
    replacesId: uuid('replaces_id'),
    supersededById: uuid('superseded_by_id'),
    overrideBy: text('override_by'),
    overrideReason: text('override_reason'),
    revokedBy: text('revoked_by'),
    revokedReason: text('revoked_reason'),
    issuedAt: ts('issued_at').notNull().defaultNow(),
    activatedAt: ts('activated_at'),
    pdfKey: text('pdf_key'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    // N-2: never two valid certificates for one candidate and course.
    uniqueIndex('certificates_one_active_uq').on(t.candidateId, t.courseId).where(sql`status = 'ACTIVE'`),
    // Never two in-flight issuances/replacements for one candidate and course.
    uniqueIndex('certificates_one_pending_uq').on(t.candidateId, t.courseId).where(sql`status = 'PENDING'`),
    check('certificates_status_chk', sql`${t.status} IN ('PENDING','ACTIVE','REVOKED','SUPERSEDED','VOID')`),
    check('certificates_override_has_reason', sql`(${t.overrideBy} IS NULL) = (${t.overrideReason} IS NULL)`),
    index('certificates_batch_idx').on(t.batchId),
    index('certificates_candidate_idx').on(t.candidateId),
  ],
);

/** Candidate-level issuance work with lease + fencing token. */
export const issuanceJobs = pgTable(
  'issuance_jobs',
  {
    certificateId: uuid('certificate_id').primaryKey().references(() => certificates.id),
    status: text('status').notNull().default('PENDING'), // PENDING | DONE | FAILED | CANCELLED
    leaseOwner: text('lease_owner'),
    leaseToken: bigint('lease_token', { mode: 'number' }).notNull().default(0),
    leaseExpiresAt: ts('lease_expires_at'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    createdAt: ts('created_at').notNull().defaultNow(),
    completedAt: ts('completed_at'),
  },
  (t) => [index('issuance_jobs_claimable_idx').on(t.createdAt).where(sql`status = 'PENDING'`)],
);

/** Per-candidate result of a batch approval: issued, or skipped and why (traceability). */
export const issuanceOutcomes = pgTable(
  'issuance_outcomes',
  {
    batchId: uuid('batch_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    revisionNo: integer('revision_no').notNull(),
    centreId: text('centre_id').notNull(),
    districtId: text('district_id').notNull(),
    outcome: text('outcome').notNull(), // ISSUED | SKIPPED_NOT_QUALIFIED | SKIPPED_ALREADY_CERTIFIED | SKIPPED_IN_PROGRESS
    certificateId: uuid('certificate_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.candidateId] })],
);

/**
 * Append-only, gapless, commit-ordered lifecycle journal: the durable record that verification
 * is rebuilt from. The runtime role is granted SELECT/INSERT only (see migration 0001).
 */
export const certificateJournal = pgTable(
  'certificate_journal',
  {
    position: bigint('position', { mode: 'number' }).primaryKey(),
    eventId: uuid('event_id').notNull().unique(),
    certificateId: uuid('certificate_id').notNull(),
    version: integer('version').notNull(),
    type: text('type').notNull(), // activated | revoked | superseded
    snapshot: jsonb('snapshot').notNull(),
    actor: jsonb('actor').notNull(),
    occurredAt: ts('occurred_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('certificate_journal_cert_version_uq').on(t.certificateId, t.version)],
);

/** Single row; its row lock serializes journal appends so positions commit in order without gaps. */
export const journalHead = pgTable('journal_head', {
  id: integer('id').primaryKey(),
  position: bigint('position', { mode: 'number' }).notNull(),
});

export const corrections = pgTable(
  'corrections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    certificateId: uuid('certificate_id').notNull().references(() => certificates.id),
    candidateId: uuid('candidate_id').notNull(),
    currentName: text('current_name').notNull(),
    requestedName: text('requested_name').notNull(),
    reason: text('reason').notNull(),
    status: text('status').notNull().default('PENDING'), // PENDING | APPROVED | REJECTED | COMPLETED | VOID
    decidedBy: text('decided_by'),
    decidedAt: ts('decided_at'),
    decisionReason: text('decision_reason'),
    replacementCertificateId: uuid('replacement_certificate_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('corrections_one_open_uq').on(t.certificateId).where(sql`status = 'PENDING'`)],
);
