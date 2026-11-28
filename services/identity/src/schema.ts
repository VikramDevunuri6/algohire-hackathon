import { boolean, date, index, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
export { outbox, inbox, deadLetters } from '@skillpass/shared';

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  name: text('name').notNull(),
  role: text('role').notNull(), // CENTRE | DISTRICT_OFFICER | QUALITY | STATE
  districtId: text('district_id'),
  centreId: text('centre_id'),
  active: boolean('active').notNull().default(true),
  failedLogins: integer('failed_logins').notNull().default(0),
  lockedUntil: ts('locked_until'),
  version: integer('version').notNull().default(1),
  createdAt: ts('created_at').notNull().defaultNow(),
});

/** Candidates who can log in with an OTP (replicated from intake's candidate registry). */
export const candidatePrincipals = pgTable(
  'candidate_principals',
  {
    candidateId: uuid('candidate_id').primaryKey(),
    name: text('name').notNull(),
    phone: text('phone').notNull(),
    dateOfBirth: date('date_of_birth').notNull(),
    version: integer('version').notNull(),
  },
  (t) => [index('candidate_principals_phone_idx').on(t.phone)],
);

/** OTP challenges: only an HMAC of the code is stored; limited attempts and lifetime. */
export const otpChallenges = pgTable(
  'otp_challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    candidateId: uuid('candidate_id').notNull(),
    codeHash: text('code_hash').notNull(),
    expiresAt: ts('expires_at').notNull(),
    attempts: integer('attempts').notNull().default(0),
    consumedAt: ts('consumed_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('otp_challenges_candidate_idx').on(t.candidateId, t.createdAt)],
);
