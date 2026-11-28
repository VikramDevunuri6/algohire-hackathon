import { sql } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
export { outbox, inbox, deadLetters } from '@skillpass/shared';

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const partners = pgTable('partners', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  webhookUrl: text('webhook_url'),
  /** AES-256-GCM sealed; needed in clear only to sign outgoing webhooks. */
  webhookSecretSealed: text('webhook_secret_sealed').notNull(),
  active: boolean('active').notNull().default(true),
  createdAt: ts('created_at').notNull().defaultNow(),
});

/** API keys: only a SHA-256 of the secret part is stored. Several can be active (rotation). */
export const apiKeys = pgTable('api_keys', {
  keyId: text('key_id').primaryKey(),
  partnerId: uuid('partner_id').notNull().references(() => partners.id),
  secretHash: text('secret_hash').notNull(),
  status: text('status').notNull().default('ACTIVE'), // ACTIVE | REVOKED
  ratePerSec: integer('rate_per_sec').notNull(),
  burst: integer('burst').notNull(),
  version: integer('version').notNull().default(1),
  createdAt: ts('created_at').notNull().defaultNow(),
  revokedAt: ts('revoked_at'),
});

/** Latest known lifecycle state per certificate (from the journal; snapshot + terminal guard). */
export const certState = pgTable('cert_state', {
  certificateId: uuid('certificate_id').primaryKey(),
  number: text('number'),
  status: text('status'),
  version: integer('version').notNull().default(0),
  replacedByNumber: text('replaced_by_number'),
  lastEventId: uuid('last_event_id'),
  lastEventType: text('last_event_type'),
  lastOccurredAt: ts('last_occurred_at'),
});

/** Which partner has seen which certificate, and at which lifecycle version. */
export const subscriptions = pgTable(
  'subscriptions',
  {
    partnerId: uuid('partner_id').notNull(),
    certificateId: uuid('certificate_id').notNull(),
    observedVersion: integer('observed_version').notNull(),
    firstCheckedAt: ts('first_checked_at').notNull().defaultNow(),
    lastCheckedAt: ts('last_checked_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.partnerId, t.certificateId] }), index('subscriptions_cert_idx').on(t.certificateId)],
);

/** Persisted independently of partner availability; one per (partner, lifecycle event). */
export const webhookJobs = pgTable(
  'webhook_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    partnerId: uuid('partner_id').notNull(),
    eventId: uuid('event_id').notNull(),
    certificateId: uuid('certificate_id').notNull(),
    payload: jsonb('payload').notNull(),
    status: text('status').notNull().default('PENDING'), // PENDING | DELIVERED | DEAD
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at').notNull().defaultNow(),
    leaseUntil: ts('lease_until'),
    lastError: text('last_error'),
    lastStatusCode: integer('last_status_code'),
    createdAt: ts('created_at').notNull().defaultNow(),
    deliveredAt: ts('delivered_at'),
  },
  (t) => [unique('webhook_jobs_partner_event_uq').on(t.partnerId, t.eventId), index('webhook_jobs_due_idx').on(t.nextAttemptAt).where(sql`status = 'PENDING'`)],
);
