import { sql } from 'drizzle-orm';
import type { Db, Logger, Tx } from '@skillpass/shared';
import type { VerifyCache } from './cache.js';

/** Journal contract (published by the certificate service; see docs/EVENTS.md). */
export interface JournalSnapshot {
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
  certificateId: string;
  version: number;
  type: string;
  snapshot: JournalSnapshot;
}

export interface RegistryStatus {
  number: string;
  status: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED';
  version: number;
  holderName: string;
  courseTitle: string;
  issuedAt: string;
  replacedByNumber: string | null;
}

export interface JournalSource {
  read(after: number, limit: number): Promise<{ head: number; events: JournalEntry[] }>;
  digest(upto: number): Promise<{ upto: number; digest: string; count: number }>;
  /** Synchronous registry check used by `consistency=strong`. */
  statuses(numbers: string[]): Promise<RegistryStatus[]>;
}

/** HTTP client for the certificate service's journal API. */
export class HttpJournalSource implements JournalSource {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs = 3_000,
  ) {}

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(this.baseUrl + path, { headers: { 'x-internal-token': this.token }, signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`journal API ${path} → ${res.status}`);
    return (await res.json()) as T;
  }

  read(after: number, limit: number) {
    return this.get<{ head: number; events: JournalEntry[] }>(`/internal/journal?after=${after}&limit=${limit}`);
  }

  digest(upto: number) {
    return this.get<{ upto: number; digest: string; count: number }>(`/internal/journal/digest?upto=${upto}`);
  }

  async statuses(numbers: string[]): Promise<RegistryStatus[]> {
    const res = await fetch(`${this.baseUrl}/internal/certificates/status`, {
      method: 'POST',
      headers: { 'x-internal-token': this.token, 'content-type': 'application/json' },
      body: JSON.stringify({ numbers }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`registry status → ${res.status}`);
    return (await res.json()) as RegistryStatus[];
  }
}

export class JournalGapError extends Error {
  constructor(expected: number, got: number) {
    super(`journal gap: expected position ${expected}, got ${got}`);
  }
}

const TERMINAL = new Set(['REVOKED', 'SUPERSEDED']);

/** Tiny async mutex: serializes live applies with the rebuild swap inside this process. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/**
 * Applies the certificate journal to the read model, strictly in position order.
 *
 * Only one instance runs it at a time (advisory-lock leader). It never applies position p unless
 * p == checkpoint + 1, so duplicates, delays and reordering in the transport cannot corrupt the
 * projection: missing positions are fetched from the journal API first.
 */
export class Projector {
  private readonly mutex = new Mutex();

  constructor(
    private readonly db: Db,
    private readonly source: JournalSource,
    private readonly log: Logger,
    private readonly cache?: VerifyCache,
  ) {}

  async activeGeneration(): Promise<number> {
    const r = await this.db.execute(sql`SELECT active_generation FROM projection_state WHERE id = 1`);
    return Number(r.rows[0]!.active_generation);
  }

  async checkpoint(generation: number): Promise<number> {
    const r = await this.db.execute(sql`SELECT position FROM checkpoints WHERE generation = ${generation}`);
    return Number(r.rows[0]?.position ?? 0);
  }

  /**
   * Applies a run of entries in one transaction (rows + checkpoint together). Entries at or below
   * the checkpoint are skipped (duplicates); an entry beyond checkpoint+1 is a gap → error.
   */
  async apply(generation: number, entries: JournalEntry[]): Promise<number> {
    const changed: JournalSnapshot[] = [];
    const position = await this.db.transaction(async (tx) => {
      const cp = await tx.execute(sql`SELECT position FROM checkpoints WHERE generation = ${generation} FOR UPDATE`);
      if (cp.rows.length === 0) throw new Error(`no checkpoint for generation ${generation}`);
      let pos = Number(cp.rows[0]!.position);
      for (const e of [...entries].sort((a, b) => a.position - b.position)) {
        if (e.position <= pos) continue;
        if (e.position !== pos + 1) throw new JournalGapError(pos + 1, e.position);
        if (await this.applyOne(tx, generation, e)) changed.push(e.snapshot);
        pos = e.position;
      }
      await tx.execute(sql`UPDATE checkpoints SET position = ${pos}, updated_at = now() WHERE generation = ${generation}`);
      return pos;
    });
    // After commit: push new versions into the cache (compare-and-set on version).
    if (this.cache && changed.length) {
      const active = await this.activeGeneration();
      if (active === generation) await this.cache.storeMany(generation, changed.map(toCached)).catch(() => undefined);
    }
    return position;
  }

  private async applyOne(tx: Tx, generation: number, e: JournalEntry): Promise<boolean> {
    const s = e.snapshot;
    const cur = await tx.execute(sql`SELECT status, version FROM cert_view WHERE generation = ${generation} AND certificate_id = ${s.certificateId} FOR UPDATE`);
    const existing = cur.rows[0] as { status: string; version: number } | undefined;
    if (existing && Number(existing.version) >= s.version) return false; // stale/duplicate
    if (existing && TERMINAL.has(existing.status) && s.status !== existing.status) {
      // Terminal states never change. A journal that says otherwise is a bug upstream: refuse to
      // resurrect, keep the safer (invalid) answer, and make the anomaly loud.
      this.log.error({ certificateId: s.certificateId, from: existing.status, to: s.status, position: e.position }, 'refusing transition out of a terminal state');
      return false;
    }
    await tx.execute(sql`
      INSERT INTO cert_view (generation, certificate_id, number, candidate_id, course_id, course_title, holder_name, issued_at, status, version, replaced_by_id, replaced_by_number, position)
      VALUES (${generation}, ${s.certificateId}, ${s.number}, ${s.candidateId}, ${s.courseId}, ${s.courseTitle}, ${s.holderName}, ${s.issuedAt}, ${s.status}, ${s.version},
              ${s.supersededBy?.certificateId ?? null}, ${s.supersededBy?.number ?? null}, ${e.position})
      ON CONFLICT (generation, certificate_id) DO UPDATE SET
        status = excluded.status, version = excluded.version, holder_name = excluded.holder_name,
        replaced_by_id = excluded.replaced_by_id, replaced_by_number = excluded.replaced_by_number, position = excluded.position`);
    return true;
  }

  /**
   * Pulls the journal until caught up with its head. When caught up, records `fresh_as_of` as the
   * time the confirming request was *sent* (a conservative lower bound on when the head was read).
   */
  async catchUp(generation: number, pageSize = 500): Promise<{ position: number; head: number }> {
    for (;;) {
      const sentAt = new Date();
      const cp = await this.checkpoint(generation);
      const page = await this.source.read(cp, pageSize);
      const position = page.events.length ? await this.apply(generation, page.events) : cp;
      if (position >= page.head) {
        await this.db.execute(sql`
          UPDATE checkpoints SET fresh_as_of = greatest(coalesce(fresh_as_of, ${sentAt}), ${sentAt}), updated_at = now()
           WHERE generation = ${generation} AND position >= ${page.head}`);
        return { position, head: page.head };
      }
      if (page.events.length === 0) return { position, head: page.head }; // head moved; next poll continues
    }
  }

  /** Live path: one catch-up of the active generation, serialized with a rebuild swap. */
  syncLive(): Promise<{ position: number; head: number }> {
    return this.mutex.run(async () => this.catchUp(await this.activeGeneration()));
  }

  /** Fast path from a NATS message: apply directly if contiguous, otherwise catch up. */
  onNudge(entry: JournalEntry): Promise<unknown> {
    return this.mutex.run(async () => {
      const g = await this.activeGeneration();
      try {
        return await this.apply(g, [entry]);
      } catch (err) {
        if (err instanceof JournalGapError) return this.catchUp(g);
        throw err;
      }
    });
  }

  /** Local digest of a generation, computed exactly like the certificate service's. */
  async digest(generation: number): Promise<{ position: number; digest: string; count: number }> {
    const { createHash } = await import('node:crypto');
    const position = await this.checkpoint(generation);
    const rows = await this.db.execute(sql`SELECT certificate_id, number, status, version, replaced_by_number FROM cert_view WHERE generation = ${generation}`);
    const lines = rows.rows.map((r) => `${r.certificate_id}|${r.number}|${r.status}|${r.version}|${r.replaced_by_number ?? ''}`).sort();
    const h = createHash('sha256');
    for (const l of lines) h.update(`${l}\n`);
    return { position, digest: h.digest('hex'), count: lines.length };
  }

  /**
   * Rebuilds the projection from the journal into a fresh generation while the live generation
   * keeps serving and updating, verifies it against the authoritative digest, then swaps.
   */
  async rebuild(): Promise<{ ok: boolean; generation: number; position: number; digest: string; authoritative: string; count: number }> {
    const g = await this.db.transaction(async (tx) => {
      const r = await tx.execute(sql`SELECT coalesce(max(generation), 0) + 1 AS g FROM checkpoints`);
      const next = Number(r.rows[0]!.g);
      await tx.execute(sql`INSERT INTO checkpoints (generation, position) VALUES (${next}, 0)`);
      await tx.execute(sql`UPDATE projection_state SET rebuilding_generation = ${next} WHERE id = 1`);
      return next;
    });
    this.log.info({ generation: g }, 'projection rebuild started');
    await this.catchUp(g); // bulk replay, concurrent with live applies to the active generation
    const result = await this.mutex.run(async () => {
      const { position } = await this.catchUp(g); // final catch-up with live applies paused
      const local = await this.digest(g);
      const remote = await this.source.digest(position);
      const ok = remote.upto === position && remote.digest === local.digest;
      const summary = { ok, generation: g, position, digest: local.digest, authoritative: remote.digest, count: local.count, at: new Date().toISOString() };
      await this.db.transaction(async (tx) => {
        if (ok) await tx.execute(sql`UPDATE projection_state SET active_generation = ${g} WHERE id = 1`);
        await tx.execute(sql`UPDATE projection_state SET rebuilding_generation = NULL, rebuild_requested_at = NULL, last_rebuild = ${JSON.stringify(summary)}::jsonb WHERE id = 1`);
      });
      return summary;
    });
    // Remove generations that no longer serve (after a grace period for in-flight readers).
    setTimeout(() => {
      void this.db
        .execute(sql`DELETE FROM cert_view WHERE generation <> (SELECT active_generation FROM projection_state WHERE id = 1) AND generation <> coalesce((SELECT rebuilding_generation FROM projection_state WHERE id = 1), -1)`)
        .catch(() => undefined);
    }, 15_000).unref();
    this.log.info(result, 'projection rebuild finished');
    return result;
  }
}

export function toCached(s: JournalSnapshot) {
  return {
    certificateId: s.certificateId,
    number: s.number,
    candidateId: s.candidateId,
    courseTitle: s.courseTitle,
    holderName: s.holderName,
    issuedAt: s.issuedAt,
    status: s.status,
    version: s.version,
    replacedByNumber: s.supersededBy?.number ?? null,
  };
}
