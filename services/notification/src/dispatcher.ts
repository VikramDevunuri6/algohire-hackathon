import { and, eq, sql } from 'drizzle-orm';
import { type Db, type EventEnvelope, type Logger, type Tx, enqueue, makeEvent } from '@skillpass/shared';
import type { Channel, MessagingProvider, ProviderStatus, SendResult } from './provider-client.js';
import { contacts, deliveries, deliveryAnomalies, deliveryAttempts, providerReceipts } from './schema.js';

export interface NotifyConfig {
  ttlSec: Record<Channel, number>;
  maxWhatsappAttempts: number;
  receiptGraceMs: number;
  reconcileDelayMs: number;
  maxReconciliations: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  giveUpAfterMs: number;
  sendTimeoutMs: number;
  publicBaseUrl: string;
  callbackBaseUrl: string;
  callbackToken: string;
}

export const DEFAULT_NOTIFY_CONFIG: Omit<NotifyConfig, 'publicBaseUrl' | 'callbackBaseUrl' | 'callbackToken'> = {
  ttlSec: { whatsapp: 600, sms: 3600 },
  maxWhatsappAttempts: 3,
  receiptGraceMs: 30_000,
  reconcileDelayMs: 5_000,
  maxReconciliations: 8,
  backoffBaseMs: 5_000,
  backoffMaxMs: 10 * 60_000,
  giveUpAfterMs: 24 * 3600_000,
  sendTimeoutMs: 5_000,
};

type Delivery = typeof deliveries.$inferSelect;
const PREFIX: Record<Channel, 'WA' | 'SMS'> = { whatsapp: 'WA', sms: 'SMS' };
const FINAL = new Set(['DELIVERED', 'FAILED', 'EXPIRED']);
const RANK: Record<string, number> = { SENDING: 0, UNKNOWN: 0, ACCEPTED: 1, SENT: 2, DELIVERED: 3, FAILED: 3, EXPIRED: 3 };

const at = (ms: number) => new Date(Date.now() + ms);

/**
 * Cross-channel delivery state machine (ARCHITECTURE §9). Invariants:
 *  1. An attempt is recorded (with its clientRef) *before* the provider is called.
 *  2. SMS is only used after WhatsApp reached a definitive non-delivery (FAILED/EXPIRED, or a
 *     definite non-acceptance). Ambiguity is always reconciled, never "fallen back" over.
 *  3. An ambiguous send is retried with the *same* clientRef (provider dedup makes it safe).
 *  4. Every transition is conditional on the row version, so the dispatcher and the receipt
 *     handler can never both apply a transition from the same state.
 */
export class Dispatcher {
  constructor(
    private readonly db: Db,
    private readonly providers: Record<Channel, MessagingProvider>,
    private readonly cfg: NotifyConfig,
    private readonly log: Logger,
    private readonly workerId: string,
    private readonly onCommit: () => void = () => undefined,
  ) {}

  // ---------------------------------------------------------------- intake of work

  async onCertificateActivated(tx: Tx, e: EventEnvelope<{ certificateId: string; number: string; candidateId: string; courseTitle: string; holderName: string }>) {
    const s = e.payload;
    await tx
      .insert(deliveries)
      .values({
        certificateId: s.certificateId,
        candidateId: s.candidateId,
        certificateNumber: s.number,
        courseTitle: s.courseTitle,
        holderName: s.holderName,
        giveUpAt: at(this.cfg.giveUpAfterMs),
      })
      .onConflictDoNothing(); // one delivery per certificate, whatever the redelivery
  }

  async onCandidateUpserted(tx: Tx, e: EventEnvelope<{ candidateId: string; name: string; phone: string; version: number }>) {
    const c = e.payload;
    await tx
      .insert(contacts)
      .values({ candidateId: c.candidateId, name: c.name, phone: c.phone, version: c.version })
      .onConflictDoUpdate({ target: contacts.candidateId, set: { name: c.name, phone: c.phone, version: c.version }, setWhere: sql`${contacts.version} < ${c.version}` });
  }

  // ---------------------------------------------------------------- transitions

  private backoff(n: number) {
    return Math.min(this.cfg.backoffMaxMs, this.cfg.backoffBaseMs * 2 ** Math.max(0, n - 1));
  }

  /** Conditional transition + snapshot event. Returns false if someone else moved the row first. */
  private async transition(d: Delivery, patch: Partial<Delivery>, extra?: (tx: Tx) => Promise<void>): Promise<boolean> {
    const ok = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(deliveries)
        .set({ ...patch, version: d.version + 1, updatedAt: new Date() })
        .where(and(eq(deliveries.id, d.id), eq(deliveries.version, d.version)))
        .returning();
      if (!row) return false;
      await extra?.(tx);
      await this.emit(tx, row);
      return true;
    });
    if (ok) this.onCommit();
    return ok;
  }

  private async emit(tx: Tx, row: Delivery) {
    await enqueue(
      tx,
      makeEvent('notify', {
        type: 'delivery.updated',
        aggregateType: 'delivery',
        aggregateId: row.id,
        aggregateVersion: row.version,
        kind: 'snapshot',
        actor: { system: 'notification' },
        payload: { deliveryId: row.id, certificateId: row.certificateId, candidateId: row.candidateId, state: row.state, channel: row.channel, deliveredChannel: row.deliveredChannel, version: row.version },
      }),
    );
  }

  private message(d: Delivery) {
    const base = this.cfg.publicBaseUrl.replace(/\/$/, '');
    return `SkillPass: ${d.holderName}, your certificate ${d.certificateNumber} for "${d.courseTitle}" has been issued. Verify: ${base}/verify/${d.certificateNumber} . Download it after logging in at ${base}/candidate`;
  }

  // ---------------------------------------------------------------- dispatcher

  async claim(limit = 20): Promise<Delivery[]> {
    const res = await this.db.execute(sql`
      UPDATE deliveries SET lease_owner = ${this.workerId}, lease_until = now() + interval '30 seconds'
       WHERE id IN (
         SELECT id FROM deliveries
          WHERE state NOT IN ('DELIVERED', 'EXHAUSTED') AND next_action_at <= now()
            AND (lease_until IS NULL OR lease_until < now())
          ORDER BY next_action_at LIMIT ${limit}
          FOR UPDATE SKIP LOCKED)
      RETURNING id`);
    const ids = res.rows.map((r) => r.id as string);
    if (!ids.length) return [];
    const rows = await Promise.all(ids.map((id) => this.db.select().from(deliveries).where(eq(deliveries.id, id))));
    return rows.flat();
  }

  async runOnce(): Promise<number> {
    const due = await this.claim();
    await Promise.all(
      due.map((d) =>
        this.step(d).catch((err) => this.log.error({ err: String(err), deliveryId: d.id }, 'delivery step failed')),
      ),
    );
    return due.length;
  }

  async step(d: Delivery): Promise<void> {
    if (Date.now() > d.giveUpAt.getTime() && !d.state.endsWith('_ACCEPTED') && !d.state.endsWith('_UNKNOWN') && !d.state.endsWith('_SENDING')) {
      await this.transition(d, { state: 'EXHAUSTED', lastError: 'gave up: no channel delivered in time' });
      return;
    }
    switch (d.state) {
      case 'QUEUED':
        return this.startAttempt(d, 'whatsapp');
      case 'WA_SENDING':
      case 'SMS_SENDING': // we crashed (or timed out) mid-call: the outcome is unknown
      case 'WA_UNKNOWN':
      case 'SMS_UNKNOWN':
      case 'WA_ACCEPTED':
      case 'SMS_ACCEPTED':
        return this.reconcile(d);
      case 'WA_FAILED':
        return d.waAttempts < this.cfg.maxWhatsappAttempts ? this.startAttempt(d, 'whatsapp') : this.startAttempt(d, 'sms');
      case 'SMS_FAILED':
        return this.startAttempt(d, 'sms'); // keeps trying (with backoff) until giveUpAt
      default:
        return;
    }
  }

  private async startAttempt(d: Delivery, channel: Channel) {
    const [contact] = await this.db.select().from(contacts).where(eq(contacts.candidateId, d.candidateId));
    if (!contact) {
      // The candidate's contact snapshot has not arrived yet (events can be out of order).
      await this.transition(d, { nextActionAt: at(2_000), leaseUntil: null, lastError: 'waiting for contact details' });
      return;
    }
    const n = (channel === 'whatsapp' ? d.waAttempts : d.smsAttempts) + 1;
    const clientRef = `${d.id}:${channel}:${n}`;
    const p = PREFIX[channel];
    const sending: Partial<Delivery> = {
      state: `${p}_SENDING`,
      channel,
      currentClientRef: clientRef,
      reconciliations: 0,
      expiresAt: null,
      nextActionAt: at(this.cfg.sendTimeoutMs + this.cfg.reconcileDelayMs),
      ...(channel === 'whatsapp' ? { waAttempts: n } : { smsAttempts: n }),
    };
    // Invariant 1: the attempt exists before the provider hears about it.
    const recorded = await this.transition(d, sending, async (tx) => {
      await tx.insert(deliveryAttempts).values({ deliveryId: d.id, channel, attemptNo: n, clientRef });
    });
    if (!recorded) return;
    const current = { ...d, ...sending, version: d.version + 1 } as Delivery;
    await this.send(current, channel, contact.phone);
  }

  private async send(d: Delivery, channel: Channel, phone: string) {
    const result: SendResult = await this.providers[channel].send({
      clientRef: d.currentClientRef!,
      to: phone,
      body: this.message(d),
      ttlSeconds: this.cfg.ttlSec[channel],
      callbackUrl: `${this.cfg.callbackBaseUrl}/callbacks/${channel}?token=${encodeURIComponent(this.cfg.callbackToken)}`,
    });
    await this.applySendResult(d, channel, result);
  }

  private async applySendResult(d: Delivery, channel: Channel, r: SendResult) {
    const p = PREFIX[channel];
    if (r.kind === 'accepted') {
      const expiresAt = new Date(Date.now() + this.cfg.ttlSec[channel] * 1000);
      await this.transition(d, { state: `${p}_ACCEPTED`, expiresAt, nextActionAt: new Date(expiresAt.getTime() + this.cfg.receiptGraceMs), leaseUntil: null, lastError: null }, (tx) =>
        this.setAttempt(tx, d.currentClientRef!, 'ACCEPTED', r.providerMessageId),
      );
    } else if (r.kind === 'ambiguous') {
      await this.transition(d, { state: `${p}_UNKNOWN`, nextActionAt: at(this.cfg.reconcileDelayMs), leaseUntil: null, lastError: r.error }, (tx) =>
        this.setAttempt(tx, d.currentClientRef!, 'UNKNOWN'),
      );
    } else {
      const attempts = channel === 'whatsapp' ? d.waAttempts : d.smsAttempts;
      await this.transition(d, { state: `${p}_FAILED`, nextActionAt: at(this.backoff(attempts)), leaseUntil: null, lastError: r.error }, (tx) =>
        this.setAttempt(tx, d.currentClientRef!, 'FAILED', undefined, r.error),
      );
    }
  }

  private async setAttempt(tx: Tx, clientRef: string, status: string, providerMessageId?: string, error?: string) {
    await tx
      .update(deliveryAttempts)
      .set({ status, ...(providerMessageId ? { providerMessageId } : {}), ...(error ? { error } : {}), ...(FINAL.has(status) ? { finishedAt: new Date() } : {}) })
      .where(and(eq(deliveryAttempts.clientRef, clientRef), sql`NOT (${deliveryAttempts.status} IN ('DELIVERED','FAILED','EXPIRED'))`));
  }

  /** Ask the provider what happened to the current attempt (ARCHITECTURE §9.2). */
  private async reconcile(d: Delivery) {
    const channel = d.channel as Channel;
    const p = PREFIX[channel];
    const status = await this.providers[channel].status(d.currentClientRef!);
    if (status === 'UNREACHABLE') {
      await this.transition(d, { nextActionAt: at(this.backoff(d.reconciliations + 1)), reconciliations: d.reconciliations + 1, leaseUntil: null, lastError: 'provider unreachable for reconciliation' });
      return;
    }
    if (status === 'NOT_FOUND') {
      if (d.state === `${p}_ACCEPTED`) {
        await this.anomaly(d.id, 'ACCEPTED_MESSAGE_LOST', `provider no longer knows ${d.currentClientRef}`);
        await this.failCurrent(d, channel, 'provider lost an accepted message');
        return;
      }
      if (d.reconciliations >= this.cfg.maxReconciliations) {
        await this.failCurrent(d, channel, 'provider never accepted the message');
        return;
      }
      // Never reached the provider: resend with the SAME clientRef (dedup makes this safe).
      const [contact] = await this.db.select().from(contacts).where(eq(contacts.candidateId, d.candidateId));
      const resending = { state: `${p}_SENDING`, reconciliations: d.reconciliations + 1, nextActionAt: at(this.cfg.sendTimeoutMs + this.cfg.reconcileDelayMs) };
      if (await this.transition(d, resending)) await this.send({ ...d, ...resending, version: d.version + 1 } as Delivery, channel, contact!.phone);
      return;
    }
    await this.applyStatus(d, channel, d.currentClientRef!, status, 'reconcile');
  }

  private async failCurrent(d: Delivery, channel: Channel, why: string) {
    const attempts = channel === 'whatsapp' ? d.waAttempts : d.smsAttempts;
    await this.transition(d, { state: `${PREFIX[channel]}_FAILED`, nextActionAt: at(this.backoff(attempts)), leaseUntil: null, lastError: why }, (tx) =>
      this.setAttempt(tx, d.currentClientRef!, 'FAILED', undefined, why),
    );
  }

  /**
   * Applies a provider status (from a callback or from reconciliation) with precedence:
   * ACCEPTED < SENT < DELIVERED/FAILED/EXPIRED (final). Stale and duplicate statuses are no-ops.
   */
  private async applyStatus(d: Delivery, channel: Channel, clientRef: string, status: ProviderStatus, source: string): Promise<'applied' | 'noop' | 'conflict'> {
    const p = PREFIX[channel];
    const [attempt] = await this.db.select().from(deliveryAttempts).where(eq(deliveryAttempts.clientRef, clientRef));
    if (!attempt) return 'noop';
    const isCurrent = d.currentClientRef === clientRef;
    if (FINAL.has(attempt.status)) {
      if (status === 'DELIVERED' && attempt.status !== 'DELIVERED') {
        // Contract violation: delivered after we were told it would not be.
        await this.anomaly(d.id, 'DELIVERED_AFTER_FINAL_FAILURE', `${clientRef} was ${attempt.status}, now DELIVERED (${source})`);
      }
      return 'noop';
    }
    if (status === 'DELIVERED') {
      if (d.state === 'DELIVERED') {
        if (d.deliveredChannel && d.currentClientRef !== clientRef) await this.anomaly(d.id, 'DUPLICATE_DELIVERY', `${clientRef} delivered after ${d.deliveredChannel} already delivered`);
        await this.db.transaction((tx) => this.setAttempt(tx, clientRef, 'DELIVERED'));
        return 'noop';
      }
      if (!isCurrent) await this.anomaly(d.id, 'LATE_DELIVERY_OF_OLD_ATTEMPT', `${clientRef} delivered while ${d.currentClientRef} is current`);
      return (await this.transition(d, { state: 'DELIVERED', deliveredChannel: channel, deliveredAt: new Date(), leaseUntil: null, lastError: null }, (tx) => this.setAttempt(tx, clientRef, 'DELIVERED'))) ? 'applied' : 'conflict';
    }
    if (!isCurrent) {
      if (FINAL.has(status)) await this.db.transaction((tx) => this.setAttempt(tx, clientRef, status));
      return 'noop';
    }
    if (status === 'FAILED' || status === 'EXPIRED') {
      const attempts = channel === 'whatsapp' ? d.waAttempts : d.smsAttempts;
      const ok = await this.transition(d, { state: `${p}_FAILED`, nextActionAt: at(attempts < this.cfg.maxWhatsappAttempts || channel === 'sms' ? this.backoff(attempts) : 0), leaseUntil: null, lastError: `provider reported ${status}` }, (tx) =>
        this.setAttempt(tx, clientRef, status),
      );
      return ok ? 'applied' : 'conflict';
    }
    // ACCEPTED / SENT: accepted but not final. Never fall back while it could still deliver.
    if (RANK[status]! < RANK[attempt.status]!) return 'noop'; // stale (out-of-order) status
    const expiresAt = d.expiresAt ?? new Date(attempt.startedAt.getTime() + this.cfg.ttlSec[channel] * 1000);
    const overdue = Date.now() > expiresAt.getTime() + this.cfg.receiptGraceMs;
    if (overdue && source === 'reconcile') await this.anomaly(d.id, 'NOT_FINAL_AFTER_TTL', `${clientRef} still ${status} after its TTL`);
    const ok = await this.transition(
      d,
      { state: `${p}_ACCEPTED`, expiresAt, nextActionAt: overdue ? at(this.backoff(d.reconciliations + 1)) : new Date(expiresAt.getTime() + this.cfg.receiptGraceMs), reconciliations: overdue ? d.reconciliations + 1 : d.reconciliations, leaseUntil: null },
      (tx) => this.setAttempt(tx, clientRef, status),
    );
    return ok ? 'applied' : 'conflict';
  }

  private async anomaly(deliveryId: string, kind: string, detail: string) {
    this.log.error({ deliveryId, kind, detail }, 'provider contract anomaly');
    await this.db.insert(deliveryAnomalies).values({ deliveryId, kind, detail });
  }

  // ---------------------------------------------------------------- receipts

  /** Provider callback. Duplicates are dropped; out-of-order statuses are ignored by precedence. */
  async onReceipt(channel: Channel, r: { clientRef: string; providerMessageId?: string; status: ProviderStatus; occurredAt?: string }) {
    const inserted = await this.db
      .insert(providerReceipts)
      .values({ channel, clientRef: r.clientRef, providerMessageId: r.providerMessageId, status: r.status, occurredAt: r.occurredAt ? new Date(r.occurredAt) : null })
      .onConflictDoNothing()
      .returning({ id: providerReceipts.id });
    if (inserted.length === 0) return 'duplicate';
    const [attempt] = await this.db.select().from(deliveryAttempts).where(eq(deliveryAttempts.clientRef, r.clientRef));
    if (!attempt) return 'unknown';
    // The dispatcher may move the row concurrently; re-read and re-apply on a version conflict.
    for (let i = 0; i < 10; i++) {
      const [d] = await this.db.select().from(deliveries).where(eq(deliveries.id, attempt.deliveryId));
      if (!d) return 'unknown';
      const outcome = await this.applyStatus(d, channel, r.clientRef, r.status, 'callback');
      if (outcome !== 'conflict') return outcome;
      await new Promise((res) => setTimeout(res, 10 + Math.random() * 40));
    }
    // Still conflicting: leave it to reconciliation (the receipt row is stored).
    return 'deferred';
  }

  // ---------------------------------------------------------------- queries

  async stuck() {
    const res = await this.db.execute(sql`
      SELECT id, certificate_id, certificate_number, state, channel, wa_attempts, sms_attempts, last_error, next_action_at, updated_at
        FROM deliveries
       WHERE state = 'EXHAUSTED' OR (state <> 'DELIVERED' AND created_at < now() - interval '15 minutes')
       ORDER BY updated_at`);
    const anomalies = await this.db.select().from(deliveryAnomalies).orderBy(sql`created_at DESC`).limit(100);
    return { deliveries: res.rows, anomalies };
  }

  async forCertificate(certificateId: string) {
    const [d] = await this.db.select().from(deliveries).where(eq(deliveries.certificateId, certificateId));
    if (!d) return null;
    const attempts = await this.db.select().from(deliveryAttempts).where(eq(deliveryAttempts.deliveryId, d.id)).orderBy(deliveryAttempts.startedAt);
    return { delivery: d, attempts };
  }

  /** Manual resend after EXHAUSTED (state office). Starts a fresh SMS-first cycle. */
  async resend(deliveryId: string) {
    const [d] = await this.db.select().from(deliveries).where(eq(deliveries.id, deliveryId));
    if (!d || d.state !== 'EXHAUSTED') return false;
    return this.transition(d, { state: 'SMS_FAILED', nextActionAt: new Date(), giveUpAt: at(this.cfg.giveUpAfterMs), lastError: 'manual resend' });
  }
}
