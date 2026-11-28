import { sql } from 'drizzle-orm';
import { boolean, date, index, integer, jsonb, numeric, pgTable, primaryKey, serial, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
export { outbox, inbox, deadLetters } from '@skillpass/shared';

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const courses = pgTable('courses', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: text('code').notNull().unique(),
  title: text('title').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

/** Immutable: a rule change inserts version n+1; rows are never updated. */
export const ruleVersions = pgTable(
  'rule_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    courseId: uuid('course_id').notNull().references(() => courses.id),
    version: integer('version').notNull(),
    rules: jsonb('rules').notNull(),
    note: text('note'),
    createdBy: text('created_by').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [unique('rule_versions_course_version_uq').on(t.courseId, t.version)],
);

/** Stable candidate identity across centres: one row per real person (keyed by HMAC of their ID). */
export const candidates = pgTable('candidates', {
  id: uuid('id').primaryKey().defaultRandom(),
  identityKey: text('identity_key').notNull().unique(),
  idType: text('id_type').notNull(),
  name: text('name').notNull(),
  phone: text('phone').notNull(),
  dateOfBirth: date('date_of_birth').notNull(),
  version: integer('version').notNull().default(1),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const batches = pgTable(
  'batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Human-friendly reference shown as B-0042 (sequential; the UUID stays the real key). */
    refNo: serial('ref_no').notNull().unique(),
    centreId: text('centre_id').notNull(),
    districtId: text('district_id').notNull(),
    courseId: uuid('course_id').notNull().references(() => courses.id),
    title: text('title').notNull(),
    /** Mirrors the current revision's status for listing. */
    status: text('status').notNull().default('DRAFT'),
    currentRevision: integer('current_revision').notNull().default(1),
    createdBy: text('created_by').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('batches_centre_idx').on(t.centreId), index('batches_district_idx').on(t.districtId)],
);

/**
 * A revision is editable while DRAFT and immutable once SUBMITTED: it pins the rule version
 * in force at submission and keeps its own evaluations forever. A send-back leads to revision n+1.
 */
export const batchRevisions = pgTable(
  'batch_revisions',
  {
    batchId: uuid('batch_id').notNull().references(() => batches.id),
    revisionNo: integer('revision_no').notNull(),
    status: text('status').notNull().default('DRAFT'), // DRAFT | SUBMITTED | RETURNED | APPROVED | REJECTED
    stage: text('stage'),
    ruleVersionId: uuid('rule_version_id').references(() => ruleVersions.id),
    submittedAt: ts('submitted_at'),
    submittedBy: text('submitted_by'),
    decisionReason: text('decision_reason'),
    /** Version of the workflow status snapshot last applied (out-of-order guard). */
    statusVersion: integer('status_version').notNull().default(0),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.revisionNo] })],
);

export const revisionRows = pgTable(
  'revision_rows',
  {
    batchId: uuid('batch_id').notNull(),
    revisionNo: integer('revision_no').notNull(),
    rowNo: integer('row_no').notNull(),
    candidateId: uuid('candidate_id').notNull().references(() => candidates.id),
    name: text('name').notNull(),
    attendancePct: numeric('attendance_pct', { mode: 'number' }).notNull(),
    marks: jsonb('marks').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.batchId, t.revisionNo, t.candidateId] }),
    unique('revision_rows_row_uq').on(t.batchId, t.revisionNo, t.rowNo),
  ],
);

/** Stored only for submitted revisions: the decision record "who qualified, why, under which rule". */
export const evaluations = pgTable(
  'evaluations',
  {
    batchId: uuid('batch_id').notNull(),
    revisionNo: integer('revision_no').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    ruleVersionId: uuid('rule_version_id').notNull().references(() => ruleVersions.id),
    qualified: boolean('qualified').notNull(),
    reasons: jsonb('reasons').notNull(),
    evaluatedAt: ts('evaluated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.revisionNo, t.candidateId] })],
);

/** Best-effort local view of active certificates (from the journal) to warn about re-enrolment. */
export const certifiedCandidates = pgTable(
  'certified_candidates',
  {
    certificateId: uuid('certificate_id').primaryKey(),
    candidateId: uuid('candidate_id').notNull(),
    courseId: uuid('course_id').notNull(),
    status: text('status').notNull(),
    version: integer('version').notNull(),
  },
  (t) => [index('certified_candidates_lookup_idx').on(t.candidateId, t.courseId).where(sql`status = 'ACTIVE'`)],
);
