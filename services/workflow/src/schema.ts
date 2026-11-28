import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
export { outbox, inbox, deadLetters } from '@skillpass/shared';

const ts = (name: string) => timestamp(name, { withTimezone: true });

/** A submitted batch revision under review (created from `intake.revision.submitted`). */
export const revisions = pgTable(
  'revisions',
  {
    batchId: uuid('batch_id').notNull(),
    revisionNo: integer('revision_no').notNull(),
    centreId: text('centre_id').notNull(),
    districtId: text('district_id').notNull(),
    courseId: uuid('course_id').notNull(),
    courseTitle: text('course_title').notNull(),
    ruleVersionId: uuid('rule_version_id').notNull(),
    ruleVersion: integer('rule_version').notNull(),
    candidateCount: integer('candidate_count').notNull(),
    qualifiedCount: integer('qualified_count').notNull(),
    status: text('status').notNull(), // IN_REVIEW | RETURNED | REJECTED | APPROVED
    currentStage: text('current_stage'),
    decisionReason: text('decision_reason'),
    /** Incremented on every status change; consumers apply snapshots only if newer. */
    statusVersion: integer('status_version').notNull().default(1),
    submittedBy: text('submitted_by').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.revisionNo] }), index('revisions_district_idx').on(t.districtId)],
);

export const revisionCandidates = pgTable(
  'revision_candidates',
  {
    batchId: uuid('batch_id').notNull(),
    revisionNo: integer('revision_no').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    name: text('name').notNull(),
    qualified: boolean('qualified').notNull(),
    reasons: jsonb('reasons').notNull(),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.revisionNo, t.candidateId] })],
);

/** One instance per (batch, revision, stage type). Its row lock serializes every decision on it. */
export const approvalStages = pgTable(
  'approval_stages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id').notNull(),
    revisionNo: integer('revision_no').notNull(),
    stageType: text('stage_type').notNull(), // DISTRICT_REVIEW | QUALITY_REVIEW | STATE_REVIEW
    districtId: text('district_id').notNull(),
    status: text('status').notNull().default('OPEN'), // OPEN | PASSED | RETURNED | REJECTED
    quorum: integer('quorum').notNull(),
    assignedTo: text('assigned_to'),
    dueAt: ts('due_at').notNull(),
    reassignCount: integer('reassign_count').notNull().default(0),
    escalatedAt: ts('escalated_at'),
    openedAt: ts('opened_at').notNull().defaultNow(),
    closedAt: ts('closed_at'),
  },
  (t) => [
    unique('approval_stages_instance_uq').on(t.batchId, t.revisionNo, t.stageType),
    index('approval_stages_open_due_idx').on(t.dueAt).where(sql`status = 'OPEN'`),
  ],
);

/**
 * The decision record. The two unique constraints are the final guard against one person
 * satisfying a quorum twice (as themselves and again as a delegate), and against a delegate and
 * their principal both voting with the principal's authority.
 */
export const stageVotes = pgTable(
  'stage_votes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    stageId: uuid('stage_id').notNull().references(() => approvalStages.id),
    decision: text('decision').notNull(), // APPROVE | RETURN | REJECT
    reason: text('reason'),
    actualActorId: text('actual_actor_id').notNull(),
    actualActorName: text('actual_actor_name').notNull(),
    actorRole: text('actor_role').notNull(),
    representedOfficerId: text('represented_officer_id').notNull(),
    delegationId: uuid('delegation_id'),
    districtId: text('district_id').notNull(),
    batchId: uuid('batch_id').notNull(),
    revisionNo: integer('revision_no').notNull(),
    ruleVersionId: uuid('rule_version_id').notNull(),
    ruleVersion: integer('rule_version').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('stage_votes_actual_actor_uq').on(t.stageId, t.actualActorId),
    unique('stage_votes_represented_uq').on(t.stageId, t.representedOfficerId),
  ],
);

/** State-office override of an ineligible candidate: always with actor and reason (N-3). */
export const overrides = pgTable(
  'overrides',
  {
    stageId: uuid('stage_id').notNull().references(() => approvalStages.id),
    candidateId: uuid('candidate_id').notNull(),
    reason: text('reason').notNull(),
    actorId: text('actor_id').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.stageId, t.candidateId] })],
);

export const delegations = pgTable(
  'delegations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    delegatorId: text('delegator_id').notNull(),
    delegateId: text('delegate_id').notNull(),
    districtId: text('district_id').notNull(),
    startsAt: ts('starts_at').notNull(),
    endsAt: ts('ends_at').notNull(),
    revokedAt: ts('revoked_at'),
    revokedBy: text('revoked_by'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('delegations_not_self', sql`${t.delegatorId} <> ${t.delegateId}`),
    check('delegations_window', sql`${t.endsAt} > ${t.startsAt}`),
    index('delegations_delegate_idx').on(t.delegateId),
  ],
);

/** Officer directory replicated from identity (snapshot events), used for assignment. */
export const officers = pgTable('officers', {
  userId: text('user_id').primaryKey(),
  name: text('name').notNull(),
  role: text('role').notNull(),
  districtId: text('district_id'),
  active: boolean('active').notNull().default(true),
  version: integer('version').notNull(),
});

/** Audit trail of assignment changes and escalations (who, when, why). */
export const stageEvents = pgTable('stage_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  stageId: uuid('stage_id').notNull().references(() => approvalStages.id),
  type: text('type').notNull(), // OPENED | ASSIGNED | REASSIGNED | ESCALATED | VOTE | CLOSED
  fromUser: text('from_user'),
  toUser: text('to_user'),
  detail: text('detail'),
  createdAt: ts('created_at').notNull().defaultNow(),
});
