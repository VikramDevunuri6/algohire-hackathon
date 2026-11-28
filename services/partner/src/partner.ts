import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import {
  type Db,
  type EventEnvelope,
  type Logger,
  type Tx,
  badRequest,
  conflict,
  decryptSecret,
  encryptSecret,
  enqueue,
  makeEvent,
  notFound,
  randomBase32,
  randomToken,
  sha256Hex,
  signWebhook,
} from '@skillpass/shared';
import { apiKeys, certState, partners, subscriptions, webhookJobs } from './schema.js';

export interface JournalSnapshot {
  certificateId: string;
  number: string;
  status: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED';
  version: number;
  supersededBy: { certificateId: string; number: string } | null;
}

export interface PartnerConfig {
  encryptionKey: Buffer;
  allowedHosts: string[];
  allowInsecureHttp: boolean;
  defaultRatePerSec: number;
  defaultBurst: number;
  retryForMs: number;
  maxBackoffMs: number;
  baseBackoffMs: number;
  requestTimeoutMs: number;
}

const TERMINAL = new Set(['REVOKED', 'SUPERSEDED']);
type CertState = typeof certState.$inferSelect;

export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const l = ip.toLowerCase();
    return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80') || l.startsWith('::ffff:127.') || l.startsWith('::ffff:10.') || l.startsWith('::ffff:192.168.');
  }
  const [a, b] = ip.split('.').map(Number) as [number, number];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

export class PartnerService {
  constructor(
    private readonly db: Db,
    private readonly cfg: PartnerConfig,
    private readonly log: Logger,
    private readonly onCommit: () => void = () => undefined,
  ) {}

  // ---------------------------------------------------------------- SSRF guard

  /** Static checks at registration time. */
  validateWebhookUrl(raw: string): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw badRequest('INVALID_URL', 'Webhook URL is not a valid URL');
    }
    const allowlisted = this.cfg.allowedHosts.includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (allowlisted || this.cfg.allowInsecureHttp))) throw badRequest('INSECURE_URL', 'Webhook URL must use https');
    if (url.username || url.password) throw badRequest('INVALID_URL', 'Credentials in webhook URLs are not allowed');
    if (!allowlisted && isIP(url.hostname) && isPrivateAddress(url.hostname)) throw badRequest('PRIVATE_ADDRESS', 'Webhook URL must not point to a private address');
    return url;
  }

  /** Checked again at send time, after DNS resolution (defeats DNS rebinding to internal hosts). */
  private async assertSafeTarget(url: URL) {
    if (this.cfg.allowedHosts.includes(url.hostname)) return;
    const addrs = isIP(url.hostname) ? [{ address: url.hostname }] : await lookup(url.hostname, { all: true });
    if (addrs.some((a) => isPrivateAddress(a.address))) throw new Error(`refusing to call private address for ${url.hostname}`);
  }

  // ---------------------------------------------------------------- administration (state office)

  async createPartner(input: { name: string; webhookUrl?: string }) {
    if (input.webhookUrl) this.validateWebhookUrl(input.webhookUrl);
    const secret = `whsec_${randomToken(24)}`;
    const [p] = await this.db
      .insert(partners)
      .values({ name: input.name, webhookUrl: input.webhookUrl ?? null, webhookSecretSealed: encryptSecret(secret, this.cfg.encryptionKey) })
      .returning();
    // The signing secret is shown exactly once.
    return { id: p!.id, name: p!.name, webhookUrl: p!.webhookUrl, webhookSecret: secret };
  }

  async listPartners() {
    const rows = await this.db.select({ id: partners.id, name: partners.name, webhookUrl: partners.webhookUrl, active: partners.active, createdAt: partners.createdAt }).from(partners).orderBy(asc(partners.name));
    const keys = await this.db.select({ keyId: apiKeys.keyId, partnerId: apiKeys.partnerId, status: apiKeys.status, ratePerSec: apiKeys.ratePerSec, burst: apiKeys.burst, createdAt: apiKeys.createdAt }).from(apiKeys);
    return rows.map((r) => ({ ...r, keys: keys.filter((k) => k.partnerId === r.id) }));
  }

  private keyEvent(k: typeof apiKeys.$inferSelect, partnerName: string) {
    return makeEvent('partner', {
      type: 'key.changed',
      aggregateType: 'api_key',
      aggregateId: k.keyId,
      aggregateVersion: k.version,
      kind: 'snapshot',
      actor: { system: 'partner' },
      payload: { keyId: k.keyId, partnerId: k.partnerId, partnerName, secretHash: k.secretHash, status: k.status, ratePerSec: k.ratePerSec, burst: k.burst, version: k.version },
    });
  }

  /** Issues a new key (rotation = issue new, then revoke old). The full key is shown once. */
  async issueKey(partnerId: string, opts: { ratePerSec?: number; burst?: number } = {}) {
    const [p] = await this.db.select().from(partners).where(eq(partners.id, partnerId));
    if (!p) throw notFound('Partner');
    const keyId = randomBase32(16);
    const secret = randomToken(32);
    const out = await this.db.transaction(async (tx) => {
      const [k] = await tx
        .insert(apiKeys)
        .values({ keyId, partnerId, secretHash: sha256Hex(secret), ratePerSec: opts.ratePerSec ?? this.cfg.defaultRatePerSec, burst: opts.burst ?? this.cfg.defaultBurst })
        .returning();
      await enqueue(tx, this.keyEvent(k!, p.name));
      return { keyId, apiKey: `spk_${keyId}_${secret}`, ratePerSec: k!.ratePerSec, burst: k!.burst };
    });
    this.onCommit();
    return out;
  }

  async revokeKey(partnerId: string, keyId: string) {
    const out = await this.db.transaction(async (tx) => {
      const [k] = await tx
        .update(apiKeys)
        .set({ status: 'REVOKED', revokedAt: sql`now()`, version: sql`${apiKeys.version} + 1` })
        .where(and(eq(apiKeys.keyId, keyId), eq(apiKeys.partnerId, partnerId), eq(apiKeys.status, 'ACTIVE')))
        .returning();
      if (!k) throw conflict('NOT_ACTIVE', 'Key not found or already revoked');
      const [p] = await tx.select().from(partners).where(eq(partners.id, partnerId));
      await enqueue(tx, this.keyEvent(k, p!.name));
      return { keyId, status: k.status };
    });
    this.onCommit();
    return out;
  }

  async listWebhookJobs(filter: { partnerId?: string; status?: string }) {
    return this.db
      .select({ id: webhookJobs.id, partnerId: webhookJobs.partnerId, eventId: webhookJobs.eventId, certificateId: webhookJobs.certificateId, status: webhookJobs.status, attempts: webhookJobs.attempts, nextAttemptAt: webhookJobs.nextAttemptAt, lastError: webhookJobs.lastError, lastStatusCode: webhookJobs.lastStatusCode, createdAt: webhookJobs.createdAt, deliveredAt: webhookJobs.deliveredAt, payload: webhookJobs.payload })
      .from(webhookJobs)
      .where(and(filter.partnerId ? eq(webhookJobs.partnerId, filter.partnerId) : undefined, filter.status ? eq(webhookJobs.status, filter.status) : undefined))
      .orderBy(desc(webhookJobs.createdAt))
      .limit(500);
  }

  /** Manual recovery after automatic retries are exhausted. */
  async redeliver(jobId: string) {
    const [j] = await this.db
      .update(webhookJobs)
      .set({ status: 'PENDING', nextAttemptAt: sql`now()`, attempts: 0, createdAt: sql`now()`, lastError: null })
      .where(and(eq(webhookJobs.id, jobId), eq(webhookJobs.status, 'DEAD')))
      .returning();
    if (!j) throw conflict('NOT_DEAD', 'Only DEAD jobs can be redelivered manually');
    return j;
  }

  // ---------------------------------------------------------------- race-free subscription handling

  /** Locks (creating if needed) the per-certificate row both handlers serialize on. */
  private async lockCert(tx: Tx, certificateId: string): Promise<CertState> {
    await tx.insert(certState).values({ certificateId }).onConflictDoNothing();
    const [row] = await tx.select().from(certState).where(eq(certState.certificateId, certificateId)).for('update');
    return row!;
  }

  private payloadFor(s: CertState) {
    return {
      id: s.lastEventId,
      type: s.status === 'REVOKED' ? 'certificate.revoked' : 'certificate.replaced',
      occurredAt: s.lastOccurredAt?.toISOString(),
      data: { certificateNumber: s.number, status: s.status, version: s.version, ...(s.replacedByNumber ? { replacedBy: s.replacedByNumber } : {}) },
    };
  }

  private async enqueueWebhook(tx: Tx, partnerId: string, s: CertState) {
    await tx.insert(webhookJobs).values({ partnerId, eventId: s.lastEventId!, certificateId: s.certificateId, payload: this.payloadFor(s) }).onConflictDoNothing();
  }

  /**
   * Lifecycle event → update state; notify every partner whose observed version is older.
   * Snapshot semantics: only a newer version applies, and terminal states never change.
   */
  async onJournal(tx: Tx, e: EventEnvelope<JournalSnapshot>) {
    const s = e.payload;
    const cur = await this.lockCert(tx, s.certificateId);
    if (s.version <= cur.version) return;
    if (cur.status && TERMINAL.has(cur.status) && cur.status !== s.status) {
      this.log.error({ certificateId: s.certificateId, from: cur.status, to: s.status }, 'refusing transition out of a terminal state');
      return;
    }
    const [updated] = await tx
      .update(certState)
      .set({ number: s.number, status: s.status, version: s.version, replacedByNumber: s.supersededBy?.number ?? null, lastEventId: e.eventId, lastEventType: e.type, lastOccurredAt: new Date(e.occurredAt) })
      .where(eq(certState.certificateId, s.certificateId))
      .returning();
    if (!TERMINAL.has(s.status)) return;
    const subs = await tx.select().from(subscriptions).where(and(eq(subscriptions.certificateId, s.certificateId), sql`${subscriptions.observedVersion} < ${s.version}`));
    for (const sub of subs) await this.enqueueWebhook(tx, sub.partnerId, updated!);
  }

  /**
   * A partner checked these certificates at these versions. If we already know of a newer terminal
   * change (the revocation was processed before this check was recorded), notify immediately.
   */
  async onPartnerChecked(tx: Tx, e: EventEnvelope<{ partnerId: string; checks: { certificateId: string; number: string; observedVersion: number }[] }>) {
    const { partnerId } = e.payload;
    // Lock in a stable order so two concurrent handlers cannot deadlock.
    const checks = [...e.payload.checks].sort((a, b) => a.certificateId.localeCompare(b.certificateId));
    for (const c of checks) {
      const state = await this.lockCert(tx, c.certificateId);
      await tx
        .insert(subscriptions)
        .values({ partnerId, certificateId: c.certificateId, observedVersion: c.observedVersion })
        .onConflictDoUpdate({
          target: [subscriptions.partnerId, subscriptions.certificateId],
          set: { observedVersion: sql`greatest(${subscriptions.observedVersion}, excluded.observed_version)`, lastCheckedAt: sql`now()` },
        });
      if (state.version > c.observedVersion && state.status && TERMINAL.has(state.status)) await this.enqueueWebhook(tx, partnerId, state);
    }
  }

  // ---------------------------------------------------------------- delivery

  async claimJobs(limit = 20) {
    const res = await this.db.execute(sql`
      UPDATE webhook_jobs SET lease_until = now() + interval '30 seconds'
       WHERE id IN (SELECT id FROM webhook_jobs WHERE status = 'PENDING' AND next_attempt_at <= now()
                     AND (lease_until IS NULL OR lease_until < now()) ORDER BY next_attempt_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING id`);
    return res.rows.map((r) => r.id as string);
  }

  async deliver(jobId: string): Promise<'DELIVERED' | 'RETRY' | 'DEAD' | 'SKIPPED'> {
    const [job] = await this.db.select().from(webhookJobs).where(eq(webhookJobs.id, jobId));
    if (!job || job.status !== 'PENDING') return 'SKIPPED';
    const [p] = await this.db.select().from(partners).where(eq(partners.id, job.partnerId));
    let statusCode: number | null = null;
    let error: string | null = null;
    try {
      if (!p?.active || !p.webhookUrl) throw new Error('partner has no active webhook endpoint');
      const url = this.validateWebhookUrl(p.webhookUrl);
      await this.assertSafeTarget(url);
      const body = JSON.stringify(job.payload);
      const ts = Math.floor(Date.now() / 1000);
      const res = await fetch(url, {
        method: 'POST',
        redirect: 'manual', // never follow redirects (SSRF)
        headers: {
          'content-type': 'application/json',
          'user-agent': 'SkillPass-Webhooks/1.0',
          'x-skillpass-event-id': job.eventId,
          'x-skillpass-signature': signWebhook(decryptSecret(p.webhookSecretSealed, this.cfg.encryptionKey), ts, body),
        },
        body,
        signal: AbortSignal.timeout(this.cfg.requestTimeoutMs),
      });
      statusCode = res.status;
      await res.body?.cancel().catch(() => undefined);
      if (res.status >= 200 && res.status < 300) {
        await this.db.update(webhookJobs).set({ status: 'DELIVERED', deliveredAt: sql`now()`, attempts: job.attempts + 1, lastStatusCode: statusCode, leaseUntil: null }).where(eq(webhookJobs.id, jobId));
        return 'DELIVERED';
      }
      error = `HTTP ${res.status}`;
    } catch (err) {
      error = String(err).slice(0, 300);
    }
    const attempts = job.attempts + 1;
    const expired = Date.now() - job.createdAt.getTime() > this.cfg.retryForMs;
    const backoff = Math.min(this.cfg.maxBackoffMs, this.cfg.baseBackoffMs * 2 ** Math.min(attempts, 20)) * (0.75 + Math.random() * 0.5);
    await this.db
      .update(webhookJobs)
      .set({ status: expired ? 'DEAD' : 'PENDING', attempts, lastError: error, lastStatusCode: statusCode, nextAttemptAt: new Date(Date.now() + backoff), leaseUntil: null })
      .where(eq(webhookJobs.id, jobId));
    return expired ? 'DEAD' : 'RETRY';
  }

  async runOnce(): Promise<number> {
    const ids = await this.claimJobs();
    await Promise.all(ids.map((id) => this.deliver(id).catch((err) => this.log.error({ err: String(err), jobId: id }, 'webhook delivery crashed'))));
    return ids.length;
  }
}
