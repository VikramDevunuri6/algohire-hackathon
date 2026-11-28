import { bigint, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
export { outbox, inbox, deadLetters } from '@skillpass/shared';

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Read model of the certificate journal. Rows are versioned by `generation` so a rebuild can be
 * written next to the live projection and swapped in atomically (projection_state.active_generation).
 */
export const certView = pgTable(
  'cert_view',
  {
    generation: integer('generation').notNull(),
    certificateId: uuid('certificate_id').notNull(),
    number: text('number').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    courseId: uuid('course_id').notNull(),
    courseTitle: text('course_title').notNull(),
    holderName: text('holder_name').notNull(),
    issuedAt: ts('issued_at').notNull(),
    status: text('status').notNull(), // ACTIVE | REVOKED | SUPERSEDED
    version: integer('version').notNull(),
    replacedById: uuid('replaced_by_id'),
    replacedByNumber: text('replaced_by_number'),
    position: bigint('position', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.generation, t.certificateId] }), unique('cert_view_generation_number_uq').on(t.generation, t.number)],
);

/** Single row. Which generation answers queries, and the state of any rebuild. */
export const projectionState = pgTable('projection_state', {
  id: integer('id').primaryKey(),
  activeGeneration: integer('active_generation').notNull(),
  rebuildRequestedAt: ts('rebuild_requested_at'),
  rebuildingGeneration: integer('rebuilding_generation'),
  lastRebuild: jsonb('last_rebuild'),
});

/**
 * Per generation: the journal position applied so far (contiguous), and `fresh_as_of`: the send
 * time of the last journal read that confirmed we were caught up with the head. Freshness of
 * every answer is judged against this.
 */
export const checkpoints = pgTable('checkpoints', {
  generation: integer('generation').primaryKey(),
  position: bigint('position', { mode: 'number' }).notNull().default(0),
  freshAsOf: ts('fresh_as_of'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Replica of partner API keys (snapshot events from the partner service). */
export const partnerKeys = pgTable('partner_keys', {
  keyId: text('key_id').primaryKey(),
  partnerId: uuid('partner_id').notNull(),
  partnerName: text('partner_name').notNull(),
  secretHash: text('secret_hash').notNull(),
  status: text('status').notNull(), // ACTIVE | REVOKED
  ratePerSec: integer('rate_per_sec').notNull(),
  burst: integer('burst').notNull(),
  version: integer('version').notNull(),
});
