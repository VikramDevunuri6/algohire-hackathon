import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleOnce, makeEvent, signWebhook, verifyWebhookSignature } from '@skillpass/shared';
import { createProviders } from '../../../../stubs/providers/src/providers.js';
import { buildPartner } from '../../src/app.js';
import { PartnerService, type PartnerConfig } from '../../src/partner.js';
import { startTestService, tokenFor, type TestService } from '../../../../tests/support/service.js';
import { STATE } from '../../../../tests/support/fixtures.js';
import { sleep, testLog, waitFor } from '../../../../tests/support/infra.js';

const MIGRATIONS = join(import.meta.dirname, '../../drizzle');

describe('partner webhooks (real Postgres + NATS + HTTP receiver)', () => {
  let receiver: ReturnType<typeof createProviders>;
  let receiverServer: Server;
  let receiverUrl: string;
  let svc: TestService<{ service: PartnerService }>;
  let stateToken: string;
  const config: PartnerConfig = {
    encryptionKey: randomBytes(32),
    allowedHosts: ['127.0.0.1'],
    allowInsecureHttp: false,
    defaultRatePerSec: 50,
    defaultBurst: 5000,
    retryForMs: 72 * 3600_000,
    baseBackoffMs: 20,
    maxBackoffMs: 200,
    requestTimeoutMs: 2_000,
  };

  beforeAll(async () => {
    receiver = createProviders();
    receiverServer = await new Promise((r) => {
      const s = receiver.listen(0, () => r(s));
    });
    receiverUrl = `http://127.0.0.1:${(receiverServer.address() as AddressInfo).port}`;
    svc = await startTestService('partner', MIGRATIONS, (ctx) => buildPartner(ctx, { config, pollMs: 30 }));
    stateToken = await tokenFor(STATE);
  });
  afterAll(async () => {
    await svc.drop();
    receiverServer.closeAllConnections();
    await new Promise((r) => receiverServer.close(r));
  });

  const db = () => svc.ctx.database.db;

  async function newPartner() {
    const portalId = randomUUID();
    const r = await svc.call('POST', '/', { token: stateToken, body: { name: `Portal ${portalId.slice(0, 4)}`, webhookUrl: `${receiverUrl}/partner-portal/${portalId}/webhooks` } });
    expect(r.status).toBe(201);
    return { id: r.body.id as string, secret: r.body.webhookSecret as string, portalId };
  }

  const journal = (certificateId: string, number: string, status: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED', version: number, supersededBy?: string) =>
    makeEvent('cert', { type: `journal.${status === 'ACTIVE' ? 'activated' : status.toLowerCase()}`, aggregateType: 'certificate', aggregateId: certificateId, aggregateVersion: version, kind: 'delta', actor: { system: 't' }, payload: { certificateId, number, status, version, supersededBy: supersededBy ? { certificateId: randomUUID(), number: supersededBy } : null } });
  const checked = (partnerId: string, certificateId: string, number: string, observedVersion: number) =>
    makeEvent('verify', { type: 'partner.checked', aggregateType: 'partner', aggregateId: partnerId, aggregateVersion: 0, kind: 'trigger', actor: { system: 't' }, payload: { partnerId, checks: [{ certificateId, number, observedVersion }] } });

  const applyJournal = (e: ReturnType<typeof journal>) => handleOnce(db(), 'partner', e, (tx) => svc.parts.service.onJournal(tx, e as never));
  const applyCheck = (e: ReturnType<typeof checked>) => handleOnce(db(), 'partner', e, (tx) => svc.parts.service.onPartnerChecked(tx, e as never));
  const jobsFor = async (partnerId: string, certificateId: string) =>
    (await db().execute(sql`SELECT event_id, status FROM webhook_jobs WHERE partner_id = ${partnerId} AND certificate_id = ${certificateId}`)).rows;

  it('T-8: a check recorded before the revocation → notified by the lifecycle handler', async () => {
    const p = await newPartner();
    const cert = randomUUID();
    await applyJournal(journal(cert, 'SP-2026-AAAA-0000-0001', 'ACTIVE', 1));
    await applyCheck(checked(p.id, cert, 'SP-2026-AAAA-0000-0001', 1));
    await applyJournal(journal(cert, 'SP-2026-AAAA-0000-0001', 'REVOKED', 2));
    expect(await jobsFor(p.id, cert)).toHaveLength(1);
  });

  it('T-8: the revocation processed before the check was recorded → notified by the subscription handler', async () => {
    const p = await newPartner();
    const cert = randomUUID();
    await applyJournal(journal(cert, 'SP-2026-AAAA-0000-0002', 'ACTIVE', 1));
    await applyJournal(journal(cert, 'SP-2026-AAAA-0000-0002', 'REVOKED', 2)); // the partner saw v1 just before this
    await applyCheck(checked(p.id, cert, 'SP-2026-AAAA-0000-0002', 1));
    expect(await jobsFor(p.id, cert)).toHaveLength(1);
  });

  it('T-8: a partner that checked after the revocation (already saw it) is not notified', async () => {
    const p = await newPartner();
    const cert = randomUUID();
    await applyJournal(journal(cert, 'SP-2026-AAAA-0000-0003', 'ACTIVE', 1));
    await applyJournal(journal(cert, 'SP-2026-AAAA-0000-0003', 'REVOKED', 2));
    await applyCheck(checked(p.id, cert, 'SP-2026-AAAA-0000-0003', 2));
    expect(await jobsFor(p.id, cert)).toHaveLength(0);
  });

  it('T-8: revocation and check processed concurrently (30 rounds) → exactly one webhook each time', async () => {
    const p = await newPartner();
    for (let i = 0; i < 30; i++) {
      const cert = randomUUID();
      const number = `SP-2026-RACE-${String(i).padStart(4, '0')}-0000`;
      await applyJournal(journal(cert, number, 'ACTIVE', 1));
      await Promise.all([applyJournal(journal(cert, number, 'REVOKED', 2)), applyCheck(checked(p.id, cert, number, 1))]);
      expect(await jobsFor(p.id, cert), `round ${i}`).toHaveLength(1);
    }
  });

  it('a delayed activation (older version) after the revocation changes nothing', async () => {
    const p = await newPartner();
    const cert = randomUUID();
    await applyCheck(checked(p.id, cert, 'SP-2026-AAAA-0000-0004', 1));
    await applyJournal(journal(cert, 'SP-2026-AAAA-0000-0004', 'REVOKED', 2));
    await applyJournal(journal(cert, 'SP-2026-AAAA-0000-0004', 'ACTIVE', 1)); // late
    const s = await db().execute(sql`SELECT status, version FROM cert_state WHERE certificate_id = ${cert}`);
    expect(s.rows[0]).toMatchObject({ status: 'REVOKED', version: 2 });
  });

  it('M-7: a portal offline for a while receives the signed webhook when it comes back', async () => {
    const p = await newPartner();
    await fetch(`${receiverUrl}/_chaos/partner/${p.portalId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offline: true }) });
    const cert = randomUUID();
    await applyJournal(journal(cert, 'SP-2026-AAAA-0000-0005', 'ACTIVE', 1));
    await applyCheck(checked(p.id, cert, 'SP-2026-AAAA-0000-0005', 1));
    await applyJournal(journal(cert, 'SP-2026-AAAA-0000-0005', 'SUPERSEDED', 2, 'SP-2026-NEWW-0000-0005'));
    await waitFor(async () => Number((await db().execute(sql`SELECT attempts FROM webhook_jobs WHERE partner_id = ${p.id}`)).rows[0]?.attempts ?? 0) >= 3);
    await fetch(`${receiverUrl}/_chaos/partner/${p.portalId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offline: false }) });
    const received = await waitFor(async () => {
      const list = (await (await fetch(`${receiverUrl}/partner-portal/${p.portalId}/webhooks`)).json()) as { headers: Record<string, string>; body: string }[];
      return list.length ? list : undefined;
    });
    expect(received).toHaveLength(1);
    const hook = received[0]!;
    // The partner can verify it came from us, and that it was not altered.
    expect(verifyWebhookSignature(p.secret, hook.headers['x-skillpass-signature']!, hook.body)).toBe(true);
    expect(verifyWebhookSignature(p.secret, hook.headers['x-skillpass-signature']!, hook.body.replace('SUPERSEDED', 'ACTIVE'))).toBe(false);
    expect(verifyWebhookSignature('whsec_wrong', hook.headers['x-skillpass-signature']!, hook.body)).toBe(false);
    expect(JSON.parse(hook.body)).toMatchObject({ type: 'certificate.replaced', data: { certificateNumber: 'SP-2026-AAAA-0000-0005', status: 'SUPERSEDED', replacedBy: 'SP-2026-NEWW-0000-0005' } });
    expect(hook.headers['x-skillpass-event-id']).toBe(JSON.parse(hook.body).id);
  });

  it('webhook replay protection: a signature older than the tolerance is rejected by the reference verifier', () => {
    const old = Math.floor(Date.now() / 1000) - 600;
    expect(verifyWebhookSignature('s', signWebhook('s', old, '{}'), '{}')).toBe(false);
  });

  it('after retries are exhausted the job is DEAD and can be redelivered manually', async () => {
    const p = await newPartner();
    await fetch(`${receiverUrl}/_chaos/partner/${p.portalId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offline: true }) });
    const cert = randomUUID();
    await applyCheck(checked(p.id, cert, 'SP-2026-AAAA-0000-0006', 1));
    await applyJournal(journal(cert, 'SP-2026-AAAA-0000-0006', 'REVOKED', 2));
    // Pretend the job has been failing for longer than the retry window.
    await db().execute(sql`UPDATE webhook_jobs SET created_at = now() - interval '73 hours' WHERE partner_id = ${p.id}`);
    const dead = await waitFor(async () => {
      const r = await svc.call('GET', `/webhooks?partnerId=${p.id}&status=DEAD`, { token: stateToken });
      return r.body[0];
    });
    await fetch(`${receiverUrl}/_chaos/partner/${p.portalId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offline: false }) });
    expect((await svc.call('POST', `/webhooks/${dead.id}/redeliver`, { token: stateToken })).status).toBe(200);
    await waitFor(async () => (await svc.call('GET', `/webhooks?partnerId=${p.id}&status=DELIVERED`, { token: stateToken })).body.length === 1);
  });

  it('API keys: issued once, stored hashed, revocable; changes are published for verification', async () => {
    const p = await newPartner();
    const k = await svc.call('POST', `/${p.id}/keys`, { token: stateToken, body: { burst: 2000 } });
    expect(k.body.apiKey).toMatch(/^spk_[0-9A-Z]{16}_[A-Za-z0-9_-]{40,}$/);
    const stored = await db().execute(sql`SELECT secret_hash FROM api_keys WHERE key_id = ${k.body.keyId}`);
    expect(k.body.apiKey).not.toContain(stored.rows[0]!.secret_hash);
    expect((await svc.call('DELETE', `/${p.id}/keys/${k.body.keyId}`, { token: stateToken })).body.status).toBe('REVOKED');
    const events = await db().execute(sql`SELECT envelope->'payload'->>'status' AS s, envelope->'payload' ? 'secretHash' AS has_hash FROM outbox WHERE envelope->>'type' = 'key.changed' AND envelope->>'aggregateId' = ${k.body.keyId} ORDER BY seq`);
    expect(events.rows).toEqual([{ s: 'ACTIVE', has_hash: true }, { s: 'REVOKED', has_hash: true }]);
    expect(JSON.stringify(events.rows)).not.toContain(k.body.apiKey.split('_')[2]);
    // Only the state office manages partners.
    expect((await svc.call('POST', `/${p.id}/keys`, { token: await tokenFor({ sub: 'c', role: 'CENTRE', name: 'c', centreId: 'x', districtId: 'y' }) })).status).toBe(403);
  });

  it('SSRF: private, loopback, credentialed and plain-http targets are refused unless allow-listed', async () => {
    const strict = new PartnerService(db(), { ...config, allowedHosts: [] }, testLog);
    for (const bad of ['http://portal.example.com/hook', 'https://10.0.0.5/hook', 'https://127.0.0.1/hook', 'https://169.254.169.254/latest', 'https://user:pw@portal.example.com/x', 'ftp://x/y']) {
      expect(() => strict.validateWebhookUrl(bad), bad).toThrow();
    }
    expect(() => strict.validateWebhookUrl('https://portal.example.com/hook')).not.toThrow();
    // DNS rebinding: a public-looking name that resolves to loopback is refused at send time.
    const [p] = (await db().execute(sql`INSERT INTO partners (name, webhook_url, webhook_secret_sealed) VALUES ('rebind', 'https://localhost/hook', 'x') RETURNING id`)).rows;
    const [job] = (await db().execute(sql`INSERT INTO webhook_jobs (partner_id, event_id, certificate_id, payload) VALUES (${p!.id}, ${randomUUID()}, ${randomUUID()}, '{}') RETURNING id`)).rows;
    await strict.deliver(job!.id as string);
    const r = await db().execute(sql`SELECT last_error FROM webhook_jobs WHERE id = ${job!.id}`);
    expect(String(r.rows[0]!.last_error)).toMatch(/refusing to call private address/);
    await sleep(10);
  });
});
