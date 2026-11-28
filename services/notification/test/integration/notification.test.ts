import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { handleOnce, makeEvent } from '@skillpass/shared';
import { createProviders } from '../../../../stubs/providers/src/providers.js';
import { buildNotification } from '../../src/app.js';
import { DEFAULT_NOTIFY_CONFIG, type Dispatcher, type NotifyConfig } from '../../src/dispatcher.js';
import { HttpProvider } from '../../src/provider-client.js';
import { startTestService, type TestService } from '../../../../tests/support/service.js';
import { waitFor } from '../../../../tests/support/infra.js';

const MIGRATIONS = join(import.meta.dirname, '../../drizzle');

describe('notification: cross-channel effectively-once delivery (real Postgres + provider stand-ins over HTTP)', () => {
  let providers: ReturnType<typeof createProviders>;
  let providerServer: Server;
  let providerUrl: string;
  let svc: TestService<{ dispatcher: Dispatcher }>;
  const config: NotifyConfig = {
    ...DEFAULT_NOTIFY_CONFIG,
    ttlSec: { whatsapp: 1, sms: 2 },
    receiptGraceMs: 300,
    reconcileDelayMs: 200,
    maxReconciliations: 20,
    backoffBaseMs: 50,
    backoffMaxMs: 400,
    sendTimeoutMs: 300,
    publicBaseUrl: 'http://skillpass.test',
    callbackBaseUrl: '',
    callbackToken: 'cb-token',
  };

  beforeAll(async () => {
    providers = createProviders();
    providerServer = await new Promise((r) => {
      const s = providers.listen(0, () => r(s));
    });
    providerUrl = `http://127.0.0.1:${(providerServer.address() as AddressInfo).port}`;
    svc = await startTestService('notification', MIGRATIONS, (ctx) =>
      buildNotification(ctx, {
        providers: { whatsapp: new HttpProvider(providerUrl, 'whatsapp', config.sendTimeoutMs), sms: new HttpProvider(providerUrl, 'sms', config.sendTimeoutMs) },
        config,
        workerId: 'test',
        pollMs: 30,
      }),
    );
    config.callbackBaseUrl = svc.url; // receipts come back over real HTTP
  });
  afterAll(async () => {
    await svc.drop();
    providerServer.closeAllConnections();
    await new Promise((r) => providerServer.close(r));
  });
  beforeEach(() => providers.reset());

  const db = () => svc.ctx.database.db;
  const chaos = (channel: 'whatsapp' | 'sms', c: Record<string, unknown>) =>
    fetch(`${providerUrl}/_chaos/${channel}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(c) });

  /** Simulates n certificates being activated for n candidates with known phones. */
  async function activate(n: number, opts: { contactsFirst?: boolean } = {}) {
    const items = Array.from({ length: n }, (_, i) => ({
      certificateId: randomUUID(),
      candidateId: randomUUID(),
      phone: `+919${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`,
      i,
    }));
    const contact = async (it: (typeof items)[number]) => {
      const e = makeEvent('intake', { type: 'candidate.upserted', aggregateType: 'candidate', aggregateId: it.candidateId, aggregateVersion: 1, kind: 'snapshot', actor: { system: 't' }, payload: { candidateId: it.candidateId, name: `C ${it.i}`, phone: it.phone, version: 1 } });
      await handleOnce(db(), 'notification', e, (tx) => svc.parts.dispatcher.onCandidateUpserted(tx, e as never));
    };
    const cert = async (it: (typeof items)[number]) => {
      const e = makeEvent('cert', { type: 'journal.activated', aggregateType: 'certificate', aggregateId: it.certificateId, aggregateVersion: 1, kind: 'delta', actor: { system: 't' }, payload: { certificateId: it.certificateId, number: `SP-2026-TEST-${String(it.i).padStart(4, '0')}-AAAA`, candidateId: it.candidateId, courseTitle: 'Welding', holderName: `C ${it.i}` } });
      await handleOnce(db(), 'notification', e, (tx) => svc.parts.dispatcher.onCertificateActivated(tx, e as never));
      return e;
    };
    if (opts.contactsFirst !== false) for (const it of items) await contact(it);
    for (const it of items) await cert(it);
    if (opts.contactsFirst === false) for (const it of items) await contact(it);
    return items;
  }

  async function settle(items: { certificateId: string }[], timeout = 30_000) {
    await waitFor(async () => {
      const r = await db().execute(sql`SELECT count(*)::int AS n FROM deliveries WHERE certificate_id IN (${sql.join(items.map((i) => sql`${i.certificateId}`), sql`, `)}) AND state = 'DELIVERED'`);
      return r.rows[0]!.n === items.length;
    }, { timeout, interval: 100 });
  }

  /** What actually reached each phone, across both providers. */
  async function deliveredPerPhone() {
    const r = (await (await fetch(`${providerUrl}/_messages`)).json()) as { messages: { to: string; channel: string; status: string }[] };
    const m = new Map<string, string[]>();
    for (const msg of r.messages) if (msg.status === 'DELIVERED') m.set(msg.to, [...(m.get(msg.to) ?? []), msg.channel]);
    return { perPhone: m, all: r.messages };
  }

  async function assertExactlyOnce(items: { phone: string }[]) {
    await new Promise((r) => setTimeout(r, config.ttlSec.sms * 1000 + 200)); // let any straggler deliver
    const { perPhone } = await deliveredPerPhone();
    for (const it of items) expect(perPhone.get(it.phone) ?? [], `phone ${it.phone}`).toHaveLength(1);
  }

  it('M-4: 75 certificates on a healthy WhatsApp → each phone gets exactly one message', async () => {
    const items = await activate(75);
    await settle(items);
    await assertExactlyOnce(items);
    const ch = await db().execute(sql`SELECT delivered_channel, count(*)::int AS n FROM deliveries WHERE state = 'DELIVERED' AND certificate_id IN (${sql.join(items.map((i) => sql`${i.certificateId}`), sql`, `)}) GROUP BY 1`);
    expect(ch.rows).toEqual([{ delivered_channel: 'whatsapp', n: 75 }]);
  });

  it('M-4: WhatsApp down → falls back to SMS, still exactly one message per phone', async () => {
    await chaos('whatsapp', { offline: true });
    const items = await activate(20);
    await settle(items);
    await assertExactlyOnce(items);
    const { all } = await deliveredPerPhone();
    expect(all.filter((m) => m.channel === 'whatsapp')).toHaveLength(0);
  });

  it('T-6: ambiguous WhatsApp timeouts are reconciled, never "fallen back" over (no SMS at all)', async () => {
    await chaos('whatsapp', { timeoutRate: 1, hangMs: 1_000 }); // accepted, but every send times out client-side
    const items = await activate(10);
    await settle(items);
    await assertExactlyOnce(items);
    const { all } = await deliveredPerPhone();
    expect(all.filter((m) => m.channel === 'sms')).toHaveLength(0);
    const attempts = await db().execute(sql`
      SELECT count(*)::int AS n FROM delivery_attempts a JOIN deliveries d ON d.id = a.delivery_id
       WHERE a.channel = 'sms' AND d.certificate_id IN (${sql.join(items.map((i) => sql`${i.certificateId}`), sql`, `)})`);
    expect(attempts.rows[0]!.n).toBe(0);
  });

  it('T-6: WhatsApp accepts but never delivers within its TTL → EXPIRED → SMS, exactly once', async () => {
    await chaos('whatsapp', { deliveryDelayMs: [5_000, 6_000] }); // beyond the 1s TTL: EXPIRED
    const items = await activate(5);
    await settle(items, 40_000);
    await assertExactlyOnce(items);
    const r = await db().execute(sql`SELECT delivered_channel, wa_attempts FROM deliveries WHERE certificate_id = ${items[0]!.certificateId}`);
    expect(r.rows[0]).toMatchObject({ delivered_channel: 'sms', wa_attempts: 3 });
  });

  it('chaos: failures, timeouts, duplicate, dropped and out-of-order receipts on both providers → still exactly once', async () => {
    await chaos('whatsapp', { failRate: 0.2, timeoutRate: 0.2, hangMs: 800, deliveryFailRate: 0.4, duplicateCallbackRate: 0.5, reorderCallbacks: true, dropCallbackRate: 0.3 });
    await chaos('sms', { failRate: 0.3, duplicateCallbackRate: 0.5, reorderCallbacks: true, dropCallbackRate: 0.3, deliveryFailRate: 0.2 });
    const items = await activate(40);
    await settle(items, 90_000);
    await assertExactlyOnce(items);
    const anomalies = await db().execute(sql`SELECT kind FROM delivery_anomalies`);
    expect(anomalies.rows).toEqual([]);
    const dupReceipts = await db().execute(sql`SELECT count(*)::int AS n FROM provider_receipts`);
    expect(dupReceipts.rows[0]!.n).toBeGreaterThan(0);
  });

  it('both providers down: nothing is lost or duplicated; delivery resumes when they return', async () => {
    await chaos('whatsapp', { offline: true });
    await chaos('sms', { offline: true });
    const items = await activate(5);
    await new Promise((r) => setTimeout(r, 1_500));
    const pending = await db().execute(sql`SELECT state FROM deliveries WHERE certificate_id IN (${sql.join(items.map((i) => sql`${i.certificateId}`), sql`, `)})`);
    expect(pending.rows.every((r) => r.state !== 'DELIVERED' && r.state !== 'EXHAUSTED')).toBe(true);
    await chaos('sms', { offline: false });
    await settle(items);
    await assertExactlyOnce(items);
  });

  it('out-of-order inputs: the certificate arrives before the contact; duplicates of the event create one delivery', async () => {
    const items = await activate(3, { contactsFirst: false });
    const again = makeEvent('cert', { type: 'journal.activated', aggregateType: 'certificate', aggregateId: items[0]!.certificateId, aggregateVersion: 1, kind: 'delta', actor: { system: 't' }, payload: { certificateId: items[0]!.certificateId, number: 'SP-2026-TEST-0000-AAAA', candidateId: items[0]!.candidateId, courseTitle: 'W', holderName: 'C' } });
    await handleOnce(db(), 'notification', again, (tx) => svc.parts.dispatcher.onCertificateActivated(tx, again as never));
    await settle(items);
    await assertExactlyOnce(items);
    const n = await db().execute(sql`SELECT count(*)::int AS n FROM deliveries WHERE certificate_id = ${items[0]!.certificateId}`);
    expect(n.rows[0]!.n).toBe(1);
  });

  it('receipts require the callback token', async () => {
    const r = await fetch(`${svc.url}/callbacks/whatsapp?token=wrong`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientRef: 'x', status: 'DELIVERED' }) });
    expect(r.status).toBe(403);
  });
});
