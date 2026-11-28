import { sql } from 'drizzle-orm';
import { bigint, index, integer, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
export { outbox, inbox, deadLetters } from '@skillpass/shared';

const ts = (name: string) => timestamp(name, { withTimezone: true });

/** Where to reach a candidate (replicated from intake's candidate registry). */
export const contacts = pgTable('contacts', {
  candidateId: uuid('candidate_id').primaryKey(),
  name: text('name').notNull(),
  phone: text('phone').notNull(),
  version: integer('version').notNull(),
});

/**
 * One row per certificate: the cross-channel delivery state machine (ARCHITECTURE §9.2).
 * `version` guards every transition (optimistic concurrency between the dispatcher and receipts).
 */
export const deliveries = pgTable(
  'deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    certificateId: uuid('certificate_id').notNull().unique(),
    candidateId: uuid('candidate_id').notNull(),
    certificateNumber: text('certificate_number').notNull(),
    courseTitle: text('course_title').notNull(),
    holderName: text('holder_name').notNull(),
    state: text('state').notNull().default('QUEUED'),
    channel: text('channel'), // channel of the current attempt
    waAttempts: integer('wa_attempts').notNull().default(0),
    smsAttempts: integer('sms_attempts').notNull().default(0),
    currentClientRef: text('current_client_ref'),
    reconciliations: integer('reconciliations').notNull().default(0),
    expiresAt: ts('expires_at'), // provider TTL deadline of the current attempt
    nextActionAt: ts('next_action_at').notNull().defaultNow(),
    leaseOwner: text('lease_owner'),
    leaseUntil: ts('lease_until'),
    deliveredChannel: text('delivered_channel'),
    deliveredAt: ts('delivered_at'),
    lastError: text('last_error'),
    giveUpAt: ts('give_up_at').notNull(),
    version: integer('version').notNull().default(1),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('deliveries_due_idx').on(t.nextActionAt).where(sql`state NOT IN ('DELIVERED', 'EXHAUSTED')`)],
);

/** Every provider attempt; clientRef is the provider idempotency key. */
export const deliveryAttempts = pgTable(
  'delivery_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deliveryId: uuid('delivery_id').notNull().references(() => deliveries.id),
    channel: text('channel').notNull(),
    attemptNo: integer('attempt_no').notNull(),
    clientRef: text('client_ref').notNull().unique(),
    providerMessageId: text('provider_message_id'),
    status: text('status').notNull().default('SENDING'), // SENDING | UNKNOWN | ACCEPTED | SENT | DELIVERED | FAILED | EXPIRED
    error: text('error'),
    startedAt: ts('started_at').notNull().defaultNow(),
    finishedAt: ts('finished_at'),
  },
  (t) => [index('delivery_attempts_delivery_idx').on(t.deliveryId)],
);

/** Raw provider callbacks; duplicates are dropped by the unique key. */
export const providerReceipts = pgTable(
  'provider_receipts',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    channel: text('channel').notNull(),
    clientRef: text('client_ref').notNull(),
    providerMessageId: text('provider_message_id'),
    status: text('status').notNull(),
    occurredAt: ts('occurred_at'),
    receivedAt: ts('received_at').notNull().defaultNow(),
  },
  (t) => [unique('provider_receipts_dedup_uq').on(t.channel, t.clientRef, t.status)],
);

/** Provider contract violations (e.g. a delivery reported after the attempt was judged failed). */
export const deliveryAnomalies = pgTable('delivery_anomalies', {
  id: uuid('id').primaryKey().defaultRandom(),
  deliveryId: uuid('delivery_id').notNull(),
  kind: text('kind').notNull(),
  detail: text('detail'),
  createdAt: ts('created_at').notNull().defaultNow(),
});
