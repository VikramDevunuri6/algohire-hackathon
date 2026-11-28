import { sql } from 'drizzle-orm';
import { type Db, type Tx, enqueue, makeEvent, safeEqual, sha256Hex } from '@skillpass/shared';
import type { CachedCert, VerifyCache } from './cache.js';

export type VerifyStatus = 'VALID' | 'REVOKED' | 'SUPERSEDED' | 'NOT_FOUND' | 'UNVERIFIABLE' | 'INVALID_FORMAT';

export interface VerifyResult {
  number: string;
  status: VerifyStatus;
  certificate?: { holderName: string; courseTitle: string; issuedAt: string };
  replacedBy?: string;
  nameMatch?: boolean;
  retryAfterSeconds?: number;
}

export const NUMBER_RE = /^SP-\d{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

/** "Ravi Kumar" → "R*** K****": enough for a human to recognise, not enough to harvest. */
export function maskName(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0] + '*'.repeat(Math.max(2, w.length - 1)))
    .join(' ');
}

export const normalizeName = (n: string) => n.toLowerCase().normalize('NFKD').replace(/[^\p{L}]+/gu, ' ').trim().replace(/\s+/g, ' ');

export interface Freshness {
  generation: number;
  position: number;
  freshAsOf: Date | null;
  fresh: boolean;
}

/**
 * Answers verification questions from the projection, applying the freshness rule:
 *  - REVOKED / SUPERSEDED are terminal → always safe to report, even from a stale copy;
 *  - VALID and NOT_FOUND require the projection to have been confirmed caught up within the
 *    freshness budget; otherwise the honest answer is UNVERIFIABLE.
 */
export class Verifier {
  private cached?: { at: number; value: Freshness };

  constructor(
    private readonly db: Db,
    private readonly cache: VerifyCache | undefined,
    private readonly freshnessBudgetMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Reads the active generation's checkpoint (cached in-process for at most 1 s). */
  async freshness(): Promise<Freshness> {
    const t = this.now();
    if (this.cached && t - this.cached.at < 1_000) return this.withFresh(this.cached.value);
    const r = await this.db.execute(sql`
      SELECT s.active_generation AS g, c.position, c.fresh_as_of
        FROM projection_state s JOIN checkpoints c ON c.generation = s.active_generation WHERE s.id = 1`);
    const row = r.rows[0]!;
    const value: Freshness = { generation: Number(row.g), position: Number(row.position), freshAsOf: row.fresh_as_of ? new Date(row.fresh_as_of as string) : null, fresh: false };
    this.cached = { at: t, value };
    return this.withFresh(value);
  }

  private withFresh(f: Freshness): Freshness {
    return { ...f, fresh: !!f.freshAsOf && this.now() - f.freshAsOf.getTime() <= this.freshnessBudgetMs };
  }

  invalidateFreshnessCache() {
    this.cached = undefined;
  }

  private async lookup(generation: number, numbers: string[]): Promise<Map<string, CachedCert>> {
    let found = new Map<string, CachedCert>();
    if (this.cache) found = await this.cache.getMany(generation, numbers).catch(() => new Map());
    const misses = numbers.filter((n) => !found.has(n));
    if (misses.length) {
      const started = this.now();
      const r = await this.db.execute(sql`
        SELECT certificate_id, number, candidate_id, course_title, holder_name, issued_at, status, version, replaced_by_number
          FROM cert_view WHERE generation = ${generation} AND number IN (${sql.join(misses.map((m) => sql`${m}`), sql`, `)})`);
      const fromDb: CachedCert[] = r.rows.map((row) => ({
        certificateId: row.certificate_id as string,
        number: row.number as string,
        candidateId: row.candidate_id as string,
        courseTitle: row.course_title as string,
        holderName: row.holder_name as string,
        issuedAt: new Date(row.issued_at as string).toISOString(),
        status: row.status as string,
        version: Number(row.version),
        replacedByNumber: (row.replaced_by_number as string | null) ?? null,
      }));
      for (const c of fromDb) found.set(c.number, c);
      // Only cache what was read quickly; a slow read is more likely to be stale (see ARCHITECTURE §4.4).
      if (this.cache && this.now() - started < 1_000) await this.cache.storeMany(generation, fromDb).catch(() => undefined);
    }
    return found;
  }

  async verify(items: { number: string; name?: string }[]): Promise<{ results: VerifyResult[]; found: CachedCert[]; freshness: Freshness }> {
    const freshness = await this.freshness();
    const valid = items.filter((i) => NUMBER_RE.test(i.number));
    const certs = await this.lookup(freshness.generation, [...new Set(valid.map((i) => i.number))]);
    const retryAfterSeconds = Math.ceil(this.freshnessBudgetMs / 1000 / 3);
    const results = items.map((i): VerifyResult => {
      if (!NUMBER_RE.test(i.number)) return { number: i.number, status: 'INVALID_FORMAT' };
      const c = certs.get(i.number);
      const nameMatch = i.name !== undefined && c ? normalizeName(i.name) === normalizeName(c.holderName) : undefined;
      const certificate = c ? { holderName: maskName(c.holderName), courseTitle: c.courseTitle, issuedAt: c.issuedAt } : undefined;
      if (c && (c.status === 'REVOKED' || c.status === 'SUPERSEDED')) {
        return { number: i.number, status: c.status, certificate, ...(c.replacedByNumber ? { replacedBy: c.replacedByNumber } : {}), ...(nameMatch !== undefined ? { nameMatch } : {}) };
      }
      if (!freshness.fresh) return { number: i.number, status: 'UNVERIFIABLE', retryAfterSeconds };
      if (!c) return { number: i.number, status: 'NOT_FOUND' };
      return { number: i.number, status: 'VALID', certificate, ...(nameMatch !== undefined ? { nameMatch } : {}) };
    });
    return { results, found: [...certs.values()], freshness };
  }

  /** Records which partner saw which certificate version (outbox → partner service). */
  async recordPartnerChecks(partnerId: string, found: CachedCert[]) {
    if (found.length === 0) return;
    await this.db.transaction((tx: Tx) =>
      enqueue(
        tx,
        makeEvent('verify', {
          type: 'partner.checked',
          aggregateType: 'partner',
          aggregateId: partnerId,
          aggregateVersion: 0,
          kind: 'trigger',
          actor: { system: 'verification' },
          payload: { partnerId, checks: found.map((c) => ({ certificateId: c.certificateId, number: c.number, observedVersion: c.version })) },
        }),
      ),
    );
  }

  /** API key format `spk_<keyId>_<secret>`; the secret is stored only as a SHA-256 hash. */
  async authenticatePartner(apiKey: string | undefined) {
    const m = /^spk_([A-Za-z0-9]{8,32})_([A-Za-z0-9_-]{20,128})$/.exec(apiKey ?? '');
    if (!m) return null;
    const r = await this.db.execute(sql`SELECT key_id, partner_id, partner_name, secret_hash, status, rate_per_sec, burst FROM partner_keys WHERE key_id = ${m[1]!}`);
    const row = r.rows[0];
    if (!row || row.status !== 'ACTIVE') return null;
    if (!safeEqual(sha256Hex(m[2]!), row.secret_hash as string)) return null;
    return { keyId: row.key_id as string, partnerId: row.partner_id as string, partnerName: row.partner_name as string, ratePerSec: Number(row.rate_per_sec), burst: Number(row.burst) };
  }

  async onPartnerKeyChanged(tx: Tx, p: { keyId: string; partnerId: string; partnerName: string; secretHash: string; status: string; ratePerSec: number; burst: number; version: number }) {
    await tx.execute(sql`
      INSERT INTO partner_keys (key_id, partner_id, partner_name, secret_hash, status, rate_per_sec, burst, version)
      VALUES (${p.keyId}, ${p.partnerId}, ${p.partnerName}, ${p.secretHash}, ${p.status}, ${p.ratePerSec}, ${p.burst}, ${p.version})
      ON CONFLICT (key_id) DO UPDATE SET partner_name = excluded.partner_name, secret_hash = excluded.secret_hash, status = excluded.status,
        rate_per_sec = excluded.rate_per_sec, burst = excluded.burst, version = excluded.version
      WHERE partner_keys.version < excluded.version`);
  }
}
