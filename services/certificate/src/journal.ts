import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { type Actor, type Db, type Tx, enqueue, makeEvent } from '@skillpass/shared';
import { certificateJournal, type certificates } from './schema.js';

export const PRODUCER = 'cert';

export type JournalType = 'activated' | 'revoked' | 'superseded';
type Certificate = typeof certificates.$inferSelect;

/** Public lifecycle state carried by every journal entry (what verification may know). */
export interface PublicSnapshot {
  certificateId: string;
  number: string;
  candidateId: string;
  courseId: string;
  courseTitle: string;
  holderName: string;
  issuedAt: string;
  status: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED';
  version: number;
  replaces: { certificateId: string; number: string } | null;
  supersededBy: { certificateId: string; number: string } | null;
}

export interface JournalEntry {
  position: number;
  eventId: string;
  certificateId: string;
  version: number;
  type: JournalType;
  snapshot: PublicSnapshot;
  occurredAt: string;
}

export function snapshotOf(
  cert: Certificate,
  related: { replaces?: { certificateId: string; number: string } | null; supersededBy?: { certificateId: string; number: string } | null } = {},
): PublicSnapshot {
  return {
    certificateId: cert.id,
    number: cert.number,
    candidateId: cert.candidateId,
    courseId: cert.courseId,
    courseTitle: cert.courseTitle,
    holderName: cert.holderName,
    issuedAt: cert.issuedAt.toISOString(),
    status: cert.status as PublicSnapshot['status'],
    version: cert.version,
    replaces: related.replaces ?? null,
    supersededBy: related.supersededBy ?? null,
  };
}

/**
 * Appends one lifecycle entry in the caller's transaction and stages its event in the outbox.
 *
 * `UPDATE journal_head … RETURNING` takes a row lock that is held until commit, so appenders are
 * serialized: positions are assigned in commit order and a rollback gives its position back.
 * The journal is therefore gapless, and a reader that has seen position N has seen everything
 * committed before it. (A sequence would allow 11 to commit before 10 and leave holes.)
 */
export async function appendJournal(tx: Tx, type: JournalType, snapshot: PublicSnapshot, actor: Actor): Promise<number> {
  const head = await tx.execute(sql`UPDATE journal_head SET position = position + 1 WHERE id = 1 RETURNING position`);
  const position = Number(head.rows[0]!.position);
  const event = makeEvent(PRODUCER, {
    type: `journal.${type}`,
    aggregateType: 'certificate',
    aggregateId: snapshot.certificateId,
    aggregateVersion: snapshot.version,
    kind: 'delta',
    position,
    actor,
    payload: snapshot,
  });
  await tx.insert(certificateJournal).values({
    position,
    eventId: event.eventId,
    certificateId: snapshot.certificateId,
    version: snapshot.version,
    type,
    snapshot,
    actor,
  });
  await enqueue(tx, event);
  return position;
}

export async function journalHead(db: Db): Promise<number> {
  const r = await db.execute(sql`SELECT position FROM journal_head WHERE id = 1`);
  return Number(r.rows[0]?.position ?? 0);
}

export async function readJournal(db: Db, after: number, limit: number): Promise<{ head: number; events: JournalEntry[] }> {
  // Read the head first: every entry up to it is committed, so the page below is complete up to `head`.
  const head = await journalHead(db);
  const rows = await db.execute(sql`
    SELECT position, event_id, certificate_id, version, type, snapshot, occurred_at
      FROM certificate_journal WHERE position > ${after} AND position <= ${head}
     ORDER BY position LIMIT ${limit}`);
  return {
    head,
    events: rows.rows.map((r) => ({
      position: Number(r.position),
      eventId: r.event_id as string,
      certificateId: r.certificate_id as string,
      version: Number(r.version),
      type: r.type as JournalType,
      snapshot: r.snapshot as PublicSnapshot,
      occurredAt: new Date(r.occurred_at as string).toISOString(),
    })),
  };
}

/** Canonical line per certificate; verification computes the identical line from its projection. */
export function digestLine(s: { certificateId: string; number: string; status: string; version: number; supersededByNumber: string | null }): string {
  return `${s.certificateId}|${s.number}|${s.status}|${s.version}|${s.supersededByNumber ?? ''}`;
}

export function digestOf(lines: string[]): string {
  const h = createHash('sha256');
  for (const l of [...lines].sort()) h.update(`${l}\n`);
  return h.digest('hex');
}

/**
 * Authoritative state as of journal position `upto`: the latest snapshot of each certificate at
 * or before it. Also checks the registry agrees with the journal when `upto` is the head.
 */
export async function journalDigest(db: Db, upto: number) {
  const rows = await db.execute(sql`
    SELECT DISTINCT ON (certificate_id) certificate_id, version, snapshot
      FROM certificate_journal WHERE position <= ${upto}
     ORDER BY certificate_id, position DESC`);
  const lines = rows.rows.map((r) => {
    const s = r.snapshot as PublicSnapshot;
    return digestLine({ certificateId: s.certificateId, number: s.number, status: s.status, version: s.version, supersededByNumber: s.supersededBy?.number ?? null });
  });
  const head = await journalHead(db);
  let registryConsistent: boolean | null = null;
  if (upto >= head) {
    const reg = await db.execute(sql`
      SELECT c.id, c.number, c.status, c.version, s.number AS superseded_by_number
        FROM certificates c LEFT JOIN certificates s ON s.id = c.superseded_by_id
       WHERE c.status IN ('ACTIVE', 'REVOKED', 'SUPERSEDED')`);
    const regLines = reg.rows.map((r) =>
      digestLine({ certificateId: r.id as string, number: r.number as string, status: r.status as string, version: Number(r.version), supersededByNumber: (r.superseded_by_number as string | null) ?? null }),
    );
    registryConsistent = digestOf(regLines) === digestOf(lines);
  }
  return { upto: Math.min(upto, head), count: lines.length, digest: digestOf(lines), registryConsistent };
}
