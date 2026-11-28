import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRedis, handleOnce, makeEvent, sha256Hex, type AdvisoryLeader, type Bus } from '@skillpass/shared';
import { buildCertificate } from '../../../certificate/src/app.js';
import type { CertificateService } from '../../../certificate/src/certificates.js';
import type { IssuanceWorker } from '../../../certificate/src/worker.js';
import { buildVerification } from '../../src/app.js';
import { VerifyCache } from '../../src/cache.js';
import { HttpJournalSource, JournalGapError, Projector, type JournalEntry, type JournalSource } from '../../src/projector.js';
import { RateLimiter } from '../../src/ratelimit.js';
import type { Verifier } from '../../src/verifier.js';
import { startTestService, tokenFor, type TestService } from '../../../../tests/support/service.js';
import { testStore } from '../../../../tests/support/s3.js';
import { STATE } from '../../../../tests/support/fixtures.js';
import { createTestBus, createTestDatabase, deleteNamespace, REDIS_URL, sleep, testLog, waitFor } from '../../../../tests/support/infra.js';

const CERT_MIGRATIONS = join(import.meta.dirname, '../../../certificate/drizzle');
const VERIFY_MIGRATIONS = join(import.meta.dirname, '../../drizzle');
const INTERNAL = 'internal-test-token';

/** A journal source that can be switched off to simulate the certificate service being unreachable. */
class SwitchableSource implements JournalSource {
  down = false;
  constructor(private readonly inner: JournalSource) {}
  read(after: number, limit: number) {
    if (this.down) return Promise.reject(new Error('certificate service unreachable'));
    return this.inner.read(after, limit);
  }
  digest(upto: number) {
    if (this.down) return Promise.reject(new Error('certificate service unreachable'));
    return this.inner.digest(upto);
  }
  statuses(numbers: string[]) {
    if (this.down) return Promise.reject(new Error('certificate service unreachable'));
    return this.inner.statuses(numbers);
  }
}

describe('verification consistency (real certificate service + Postgres + NATS + Redis)', () => {
  let bus: Bus;
  let cert: TestService<{ service: CertificateService; worker: IssuanceWorker }>;
  let ver: TestService<{ verifier: Verifier; projector: Projector; syncNow: () => Promise<void>; leader: AdvisoryLeader }>;
  let source: SwitchableSource;
  let stateToken: string;
  const redis = createRedis(REDIS_URL);

  beforeAll(async () => {
    bus = await createTestBus();
    const store = await testStore();
    cert = await startTestService('certificate', CERT_MIGRATIONS, (ctx) =>
      buildCertificate(ctx, { store, downloadSecret: 's', internalToken: INTERNAL, verifyBaseUrl: 'http://v', workerId: 'w', runWorker: true }),
    { bus });
    source = new SwitchableSource(new HttpJournalSource(cert.url, INTERNAL));
    ver = await startTestService('verification', VERIFY_MIGRATIONS, (ctx) =>
      buildVerification(ctx, { journal: source, redis, internalToken: INTERNAL, freshnessBudgetMs: 2_000, pollMs: 200, publicLimit: { capacity: 10_000, refillPerSec: 1_000 } }),
    { bus });
    stateToken = await tokenFor(STATE);
  });
  afterAll(async () => {
    await ver.drop();
    await cert.drop();
    await deleteNamespace(bus);
    await bus.close();
    redis.disconnect();
  });

  async function issue(n: number, names?: string[]) {
    const batchId = randomUUID();
    const payload = {
      batchId, revisionNo: 1, centreId: 'c', districtId: 'd', courseId: randomUUID(), courseTitle: 'Welding', ruleVersionId: randomUUID(), ruleVersion: 1,
      candidates: Array.from({ length: n }, (_, i) => ({ candidateId: randomUUID(), name: names?.[i] ?? `Ravi Kumar ${String.fromCharCode(65 + (i % 26))}`, qualified: true, override: null })),
    };
    const e = makeEvent('workflow', { type: 'batch.approved', aggregateType: 'batch', aggregateId: batchId, aggregateVersion: 1, kind: 'trigger', actor: { system: 't' }, payload });
    await handleOnce(cert.ctx.database.db, 'certificate', e, (tx) => cert.parts.service.onBatchApproved(tx, e as never));
    cert.parts.worker.kick();
    return waitFor(async () => {
      const r = await cert.ctx.database.db.execute(sql`SELECT id, number, holder_name FROM certificates WHERE batch_id = ${batchId} AND status = 'ACTIVE'`);
      return r.rows.length === n ? (r.rows as { id: string; number: string; holder_name: string }[]) : undefined;
    });
  }

  const verify = (number: string) => ver.call('GET', `/public/verify/${number}`);
  const statusOf = async (number: string) => (await verify(number)).body.status as string;

  it('F-16 / N-6: a public check shows status and minimal masked details only', async () => {
    const [c] = await issue(1, ['Ravi Kumar']);
    await waitFor(async () => (await statusOf(c!.number)) === 'VALID');
    const r = await verify(c!.number);
    expect(r.body).toMatchObject({ number: c!.number, status: 'VALID', certificate: { holderName: 'R*** K****', courseTitle: 'Welding' } });
    expect(JSON.stringify(r.body)).not.toMatch(/Ravi|candidate|phone/i);
    expect((await verify('SP-2026-0000-0000-0000')).body.status).toBe('NOT_FOUND');
    expect((await verify('not-a-number')).body.status).toBe('INVALID_FORMAT');
  });

  it('M-7: a revocation is visible to the next check within seconds (event fast path)', async () => {
    const [c] = await issue(1);
    await waitFor(async () => (await statusOf(c!.number)) === 'VALID');
    const t0 = Date.now();
    await cert.call('POST', `/certificates/${c!.id}/revoke`, { token: stateToken, body: { reason: 'Fake certificate reported' } });
    await waitFor(async () => (await statusOf(c!.number)) === 'REVOKED', { timeout: 10_000, interval: 25 });
    expect(Date.now() - t0).toBeLessThan(5_000); // the brief's bar is one minute
  });

  it('M-8: a superseded certificate shows as replaced and points to the new number', async () => {
    const [c] = await issue(1);
    const candidateId = (await cert.ctx.database.db.execute(sql`SELECT candidate_id FROM certificates WHERE id = ${c!.id}`)).rows[0]!.candidate_id as string;
    const ct = await tokenFor({ sub: 'cand', role: 'CANDIDATE', name: 'x', candidateId });
    const req = await cert.call('POST', `/certificates/${c!.id}/corrections`, { token: ct, body: { requestedName: 'Ravi Kumaar', reason: 'Spelling' } });
    const dec = await cert.call('POST', `/corrections/${req.body.id}/decision`, { token: stateToken, body: { approve: true, reason: 'verified id' } });
    cert.parts.worker.kick();
    const newNumber = await waitFor(async () => {
      const r = await cert.ctx.database.db.execute(sql`SELECT number FROM certificates WHERE id = ${dec.body.replacementCertificateId} AND status = 'ACTIVE'`);
      return r.rows[0]?.number as string | undefined;
    });
    await waitFor(async () => (await statusOf(c!.number)) === 'SUPERSEDED');
    expect((await verify(c!.number)).body.replacedBy).toBe(newNumber);
    await waitFor(async () => (await statusOf(newNumber)) === 'VALID');
  });

  it('T-7: when freshness cannot be established, VALID and NOT_FOUND become UNVERIFIABLE; terminal answers remain', async () => {
    const [valid, revoked] = await issue(2);
    await cert.call('POST', `/certificates/${revoked!.id}/revoke`, { token: stateToken, body: { reason: 'Fraud detected' } });
    await waitFor(async () => (await statusOf(revoked!.number)) === 'REVOKED' && (await statusOf(valid!.number)) === 'VALID');

    source.down = true; // certificate service partitioned away from verification
    await sleep(2_600); // > freshness budget (2s) + in-process cache (1s)
    const v = await verify(valid!.number);
    expect(v.body.status).toBe('UNVERIFIABLE');
    expect(v.body.retryAfterSeconds).toBeGreaterThan(0);
    expect((await verify('SP-2026-0000-0000-0001')).body.status).toBe('UNVERIFIABLE');
    expect(await statusOf(revoked!.number)).toBe('REVOKED'); // a stale "no" is still a correct "no"

    source.down = false;
    await waitFor(async () => (await statusOf(valid!.number)) === 'VALID', { timeout: 10_000 });
  });

  it('N-4 window (default mode): after a revocation the projection may answer VALID only until R + Δ, then UNVERIFIABLE; strong mode never does', async () => {
    const [c] = await issue(1);
    await waitFor(async () => (await statusOf(c!.number)) === 'VALID');
    // Freeze the projector (no nudges, no polls): the worst case, e.g. verification partitioned from certificate.
    await ver.parts.leader.stop();
    const R = Date.now();
    await cert.call('POST', `/certificates/${c!.id}/revoke`, { token: stateToken, body: { reason: 'stale window test' } });
    const observed: { t: number; status: string }[] = [];
    while (Date.now() - R < 4_000) {
      observed.push({ t: Date.now() - R, status: await statusOf(c!.number) });
      // Strong mode asks the registry, so it is correct immediately, every time.
      expect((await ver.call('GET', `/public/verify/${c!.number}?consistency=strong`)).body.status).toBe('REVOKED');
      await sleep(100);
    }
    const lastValid = Math.max(...observed.filter((o) => o.status === 'VALID').map((o) => o.t), -1);
    const firstUnverifiable = observed.find((o) => o.status === 'UNVERIFIABLE')?.t;
    // The documented gap: stale VALID is possible inside the window, never after it.
    expect(lastValid).toBeLessThan(2_000 + 100); // Δ = 2 s in this suite (+ one poll step)
    expect(firstUnverifiable).toBeDefined();
    expect(observed.every((o) => o.status === 'VALID' || o.status === 'UNVERIFIABLE')).toBe(true);
    ver.parts.leader.start();
    await waitFor(async () => (await statusOf(c!.number)) === 'REVOKED', { timeout: 10_000 });
  });

  it('N-4: a stale ACTIVE entry in the cache can never produce VALID (only terminal states are served from cache)', async () => {
    const [c] = await issue(1);
    await waitFor(async () => (await statusOf(c!.number)) === 'VALID');
    await cert.call('POST', `/certificates/${c!.id}/revoke`, { token: stateToken, body: { reason: 'cache test' } });
    await waitFor(async () => (await statusOf(c!.number)) === 'REVOKED');
    // Simulate the worst cache failure: a newer-looking ACTIVE entry stuck in Redis.
    const gen = (await ver.parts.verifier.freshness()).generation;
    await redis.del(`vcert:${gen}:${c!.number}`);
    await new VerifyCache(redis).storeMany(gen, [{ certificateId: c!.id, number: c!.number, candidateId: randomUUID(), courseTitle: 'W', holderName: 'X Y', issuedAt: new Date().toISOString(), status: 'ACTIVE', version: 999, replacedByNumber: null }]);
    expect(await statusOf(c!.number)).toBe('REVOKED');
  });

  it('strong mode: when the registry cannot be reached, positive answers are UNVERIFIABLE (terminal answers still served)', async () => {
    const [valid, revoked] = await issue(2);
    await cert.call('POST', `/certificates/${revoked!.id}/revoke`, { token: stateToken, body: { reason: 'strong mode test' } });
    await waitFor(async () => (await statusOf(revoked!.number)) === 'REVOKED' && (await statusOf(valid!.number)) === 'VALID');
    expect((await ver.call('GET', `/public/verify/${valid!.number}?consistency=strong`)).body.status).toBe('VALID');
    source.down = true;
    try {
      expect((await ver.call('GET', `/public/verify/${valid!.number}?consistency=strong`)).body.status).toBe('UNVERIFIABLE');
      expect((await ver.call('GET', `/public/verify/${revoked!.number}?consistency=strong`)).body.status).toBe('REVOKED');
    } finally {
      source.down = false;
    }
  });

  it('M-6 / T-1: with the broker unavailable to the projector, the journal poll keeps answers fresh and correct', async () => {
    const [c] = await issue(1);
    await waitFor(async () => (await statusOf(c!.number)) === 'VALID');
    // Revoke through the service: its outbox may or may not reach NATS; the projector does not depend on it.
    await cert.call('POST', `/certificates/${c!.id}/revoke`, { token: stateToken, body: { reason: 'Revoked while broker down' } });
    await ver.parts.syncNow(); // the poll path alone
    expect(await statusOf(c!.number)).toBe('REVOKED');
  });

  it('M-11 / T-13: rebuild from the journal while events keep arriving gives identical answers', async () => {
    const certs = await issue(12);
    for (const c of certs.slice(0, 3)) await cert.call('POST', `/certificates/${c.id}/revoke`, { token: stateToken, body: { reason: 'pre-rebuild revoke' } });
    await waitFor(async () => (await statusOf(certs[2]!.number)) === 'REVOKED');

    const accepted = await ver.call('POST', '/internal/projection/rebuild', { headers: { 'x-internal-token': INTERNAL } });
    expect(accepted.status).toBe(202);
    // Live changes during the rebuild.
    for (const c of certs.slice(3, 6)) await cert.call('POST', `/certificates/${c.id}/revoke`, { token: stateToken, body: { reason: 'during-rebuild revoke' } });
    const more = await issue(3);

    const status = await waitFor(async () => {
      const s = await ver.call('GET', '/internal/projection/status', { headers: { 'x-internal-token': INTERNAL } });
      return s.body.last_rebuild && !s.body.rebuild_requested_at ? s.body : undefined;
    }, { timeout: 30_000 });
    expect(status.last_rebuild.ok).toBe(true);
    expect(status.last_rebuild.digest).toBe(status.last_rebuild.authoritative);
    expect(status.generation).toBeGreaterThan(1);

    await ver.parts.syncNow();
    const expected = new Map([...certs.slice(0, 6).map((c) => [c.number, 'REVOKED'] as const), ...certs.slice(6).map((c) => [c.number, 'VALID'] as const), ...more.map((c) => [c.number, 'VALID'] as const)]);
    for (const [number, s] of expected) expect(await statusOf(number)).toBe(s);

    // And against the authority, at the current position.
    const local = await ver.parts.projector.digest(status.generation);
    const remote = await source.digest(local.position);
    expect(local.digest).toBe(remote.digest);
  });

  it('M-11: verification data lost entirely → replayed from position 0 with the same answers', async () => {
    const before = await ver.ctx.database.db.execute(sql`SELECT number, status FROM cert_view WHERE generation = (SELECT active_generation FROM projection_state) ORDER BY number`);
    await ver.ctx.database.db.execute(sql`DELETE FROM cert_view`);
    await ver.ctx.database.db.execute(sql`UPDATE checkpoints SET position = 0, fresh_as_of = NULL`);
    await redis.flushdb();
    await ver.parts.syncNow();
    const after = await ver.ctx.database.db.execute(sql`SELECT number, status FROM cert_view WHERE generation = (SELECT active_generation FROM projection_state) ORDER BY number`);
    expect(after.rows).toEqual(before.rows);
  });

  it('M-10: a partner checks 1,000 numbers in one request; quota is charged per lookup, isolated per partner', async () => {
    const certs = await issue(5);
    await waitFor(async () => (await statusOf(certs[4]!.number)) === 'VALID');
    const keyFor = async (burst: number) => {
      const keyId = randomUUID().replace(/-/g, '').slice(0, 16);
      const secret = randomUUID().replace(/-/g, '') + 'abcdefgh';
      await ver.ctx.database.db.transaction((tx) =>
        ver.parts.verifier.onPartnerKeyChanged(tx, { keyId, partnerId: randomUUID(), partnerName: 'Portal', secretHash: sha256Hex(secret), status: 'ACTIVE', ratePerSec: 10, burst, version: 1 }),
      );
      return `spk_${keyId}_${secret}`;
    };
    const greedy = await keyFor(1_500);
    const polite = await keyFor(1_500);
    const numbers = [...certs.map((c) => c.number), ...Array.from({ length: 995 }, (_, i) => `SP-2026-ZZZZ-ZZZZ-${String(i).padStart(4, '0').replace(/[ILOU]/g, 'Z')}`)];
    const body = { certificates: numbers.map((number) => ({ number })) };
    const first = await ver.call('POST', '/partner/v1/verify', { headers: { 'x-api-key': greedy }, body });
    expect(first.status).toBe(200);
    expect(first.body.results).toHaveLength(1_000);
    expect(first.body.results.filter((r: { status: string }) => r.status === 'VALID')).toHaveLength(5);
    // 1,000 lookups used of a 1,500 burst: another 1,000-lookup request is refused…
    const second = await ver.call('POST', '/partner/v1/verify', { headers: { 'x-api-key': greedy }, body });
    expect(second.status).toBe(429);
    expect(second.body.error.code).toBe('RATE_LIMITED');
    // …but a small one fits, and other partners and the public are unaffected.
    expect((await ver.call('POST', '/partner/v1/verify', { headers: { 'x-api-key': greedy }, body: { certificates: [{ number: certs[0]!.number }] } })).status).toBe(200);
    expect((await ver.call('POST', '/partner/v1/verify', { headers: { 'x-api-key': polite }, body })).status).toBe(200);
    expect(await statusOf(certs[0]!.number)).toBe('VALID');
    // Bad keys and oversized requests are refused without touching quota.
    expect((await ver.call('POST', '/partner/v1/verify', { headers: { 'x-api-key': 'spk_nope_nopenopenopenopenopenope' }, body })).status).toBe(401);
    const tooBig = { certificates: Array.from({ length: 1_001 }, () => ({ number: certs[0]!.number })) };
    expect((await ver.call('POST', '/partner/v1/verify', { headers: { 'x-api-key': polite }, body: tooBig })).status).toBe(400);
    // Name confirmation without revealing the name.
    const named = await ver.call('POST', '/partner/v1/verify', { headers: { 'x-api-key': polite }, body: { certificates: [{ number: certs[0]!.number, name: certs[0]!.holder_name.toUpperCase() }, { number: certs[1]!.number, name: 'Someone Else' }] } });
    expect(named.body.results.map((r: { nameMatch: boolean }) => r.nameMatch)).toEqual([true, false]);
    // Each check is recorded (with the version seen) for the partner webhook service.
    const rec = await ver.ctx.database.db.execute(sql`SELECT envelope->'payload' AS p FROM outbox WHERE envelope->>'type' = 'partner.checked' ORDER BY seq DESC LIMIT 1`);
    expect((rec.rows[0]!.p as { checks: { observedVersion: number }[] }).checks[0]!.observedVersion).toBe(1);
  });
});

describe('projector ordering rules (real Postgres, synthetic journal)', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  const entries: JournalEntry[] = [];
  const fake: JournalSource = {
    read: async (after, limit) => ({ head: entries.length, events: entries.filter((e) => e.position > after).slice(0, limit) }),
    digest: async () => ({ upto: 0, digest: '', count: 0 }),
    statuses: async () => [],
  };
  beforeAll(async () => {
    database = await createTestDatabase('verification', VERIFY_MIGRATIONS);
  });
  afterAll(() => database.drop());

  const snap = (id: string, number: string, status: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED', version: number) => ({
    certificateId: id, number, candidateId: randomUUID(), courseId: randomUUID(), courseTitle: 'T', holderName: 'A B', issuedAt: new Date().toISOString(), status, version, replaces: null, supersededBy: null,
  });
  const entry = (position: number, s: ReturnType<typeof snap>): JournalEntry => ({ position, certificateId: s.certificateId, version: s.version, type: s.status, snapshot: s });
  const statusIn = async (id: string) => (await database.db.execute(sql`SELECT status FROM cert_view WHERE certificate_id = ${id}`)).rows[0]?.status;

  it('T-14: duplicates are skipped, gaps are refused and filled from the journal, delayed issuance never resurrects', async () => {
    const p = new Projector(database.db, fake, testLog);
    const a = randomUUID();
    const b = randomUUID();
    entries.push(entry(1, snap(a, 'SP-2026-AAAA-AAAA-AAAA', 'ACTIVE', 1)), entry(2, snap(b, 'SP-2026-BBBB-BBBB-BBBB', 'ACTIVE', 1)), entry(3, snap(a, 'SP-2026-AAAA-AAAA-AAAA', 'REVOKED', 2)));

    // Out of order: position 3 first is a gap → refused, nothing applied.
    await expect(p.apply(1, [entries[2]!])).rejects.toBeInstanceOf(JournalGapError);
    expect(await statusIn(a)).toBeUndefined();
    // The nudge path fills the gap from the journal.
    await p.onNudge(entries[2]!);
    expect(await statusIn(a)).toBe('REVOKED');
    expect(await statusIn(b)).toBe('ACTIVE');
    // A delayed duplicate of the original activation (position 1) changes nothing.
    await p.apply(1, [entries[0]!]);
    expect(await statusIn(a)).toBe('REVOKED');
    // Even a bogus later entry trying to leave a terminal state is refused (terminal guard).
    entries.push(entry(4, snap(a, 'SP-2026-AAAA-AAAA-AAAA', 'ACTIVE', 3)));
    await p.catchUp(1);
    expect(await statusIn(a)).toBe('REVOKED');
    expect(await p.checkpoint(1)).toBe(4);
  });
});

describe('cache and rate limiter (real Redis)', () => {
  it('cache compare-and-set: a slow reader cannot overwrite a newer revocation with an older ACTIVE row', async () => {
    const redis = createRedis(REDIS_URL);
    await waitFor(async () => redis.status === 'ready');
    const cache = new VerifyCache(redis, 10_000);
    const number = `SP-2026-TEST-${randomUUID().slice(0, 4).toUpperCase()}-0000`;
    const base = { certificateId: randomUUID(), number, candidateId: randomUUID(), courseTitle: 'T', holderName: 'A', issuedAt: '', replacedByNumber: null };
    await cache.storeMany(99, [{ ...base, status: 'REVOKED', version: 2 }]); // projector, after commit
    await cache.storeMany(99, [{ ...base, status: 'ACTIVE', version: 1 }]); // slow reader, stale row
    expect((await cache.getMany(99, [number])).get(number)!.status).toBe('REVOKED');
    redis.disconnect();
  });

  it('T-10: with Redis down, each replica falls back to its share of the limit and caps bulk size', async () => {
    const dead = createRedis('redis://127.0.0.1:6390'); // nothing listens here
    const replicaA = new RateLimiter(dead, 2);
    const replicaB = new RateLimiter(dead, 2);
    const limit = { capacity: 1_000, refillPerSec: 1 };
    const a = await replicaA.take('k', limit, 500);
    const b = await replicaB.take('k', limit, 500);
    expect([a.allowed, a.degraded, b.allowed]).toEqual([true, true, true]);
    // Together they admitted exactly the global capacity; neither admits more.
    expect((await replicaA.take('k', limit, 10)).allowed).toBe(false);
    expect((await replicaB.take('k', limit, 10)).allowed).toBe(false);
    dead.disconnect();
  });

  it('T-10: weighted limit is global across replicas through Redis, and survives a restart of the limiter', async () => {
    const r1 = createRedis(REDIS_URL);
    const r2 = createRedis(REDIS_URL);
    await waitFor(async () => r1.status === 'ready' && r2.status === 'ready');
    const key = `test-${randomUUID()}`;
    const limit = { capacity: 1_000, refillPerSec: 1 };
    expect((await new RateLimiter(r1, 2).take(key, limit, 700)).allowed).toBe(true);
    expect((await new RateLimiter(r2, 2).take(key, limit, 700)).allowed).toBe(false); // global, not per replica
    expect((await new RateLimiter(r2, 2).take(key, limit, 300)).allowed).toBe(true);
    r1.disconnect();
    r2.disconnect();
  });
});
