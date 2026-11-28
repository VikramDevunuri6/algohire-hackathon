import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FaultInjector, InjectedFault, handleOnce, makeEvent, type Principal } from '@skillpass/shared';
import { buildCertificate } from '../../src/app.js';
import type { BatchApproved, CertificateService } from '../../src/certificates.js';
import { IssuanceWorker, StaleLeaseError } from '../../src/worker.js';
import type { S3ObjectStore } from '../../src/storage.js';
import { startTestService, tokenFor, type TestService } from '../../../../tests/support/service.js';
import { testStore } from '../../../../tests/support/s3.js';
import { CENTRE_A, CENTRE_B, STATE } from '../../../../tests/support/fixtures.js';
import { sleep, testLog } from '../../../../tests/support/infra.js';

const MIGRATIONS = join(import.meta.dirname, '../../drizzle');
const INTERNAL = 'internal-test-token';

describe('certificate service (real Postgres + NATS + S3)', () => {
  let svc: TestService<{ service: CertificateService; worker: IssuanceWorker }>;
  let store: S3ObjectStore;
  let stateToken: string;

  beforeAll(async () => {
    store = await testStore();
    svc = await startTestService('certificate', MIGRATIONS, (ctx) =>
      buildCertificate(ctx, { store, downloadSecret: 'dl-secret', internalToken: INTERNAL, verifyBaseUrl: 'http://verify.test', workerId: 'w-main', runWorker: false }),
    );
    stateToken = await tokenFor(STATE);
  });
  afterAll(() => svc.drop());

  const db = () => svc.ctx.database.db;
  const worker = (id: string, opts: { leaseMs?: number; faults?: FaultInjector } = {}) =>
    new IssuanceWorker(db(), store, testLog, { workerId: id, leaseMs: opts.leaseMs ?? 60_000, verifyBaseUrl: 'http://verify.test', faults: opts.faults, batchSize: 10 });

  async function drain(w: IssuanceWorker) {
    while ((await w.runOnce()) > 0);
  }

  function approval(opts: { n: number; unqualified?: number[]; overrides?: Record<number, { by: string; reason: string }>; candidateIds?: string[]; courseId?: string; centreId?: string }): BatchApproved {
    return {
      batchId: randomUUID(),
      revisionNo: 1,
      centreId: opts.centreId ?? 'centre-a',
      districtId: 'district-1',
      courseId: opts.courseId ?? randomUUID(),
      courseTitle: 'Solar Technician',
      ruleVersionId: randomUUID(),
      ruleVersion: 2,
      candidates: Array.from({ length: opts.n }, (_, i) => ({
        candidateId: opts.candidateIds?.[i] ?? randomUUID(),
        name: `Candidate ${i}`,
        qualified: !opts.unqualified?.includes(i),
        override: opts.overrides?.[i] ?? null,
      })),
    };
  }

  async function approve(payload: BatchApproved, eventId?: string) {
    const e = makeEvent('workflow', { type: 'batch.approved', aggregateType: 'batch', aggregateId: payload.batchId, aggregateVersion: 5, kind: 'trigger', actor: { userId: STATE.sub }, payload });
    if (eventId) e.eventId = eventId;
    await handleOnce(db(), 'certificate', e, (tx) => svc.parts.service.onBatchApproved(tx, e as never));
    return e;
  }

  const rows = async (q: ReturnType<typeof sql>) => (await db().execute(q)).rows;

  /** Drizzle wraps driver errors ("Failed query: …"); the Postgres error is the cause. */
  async function expectPgError(p: Promise<unknown>, re: RegExp) {
    const err = await p.then(() => undefined, (e: unknown) => e as { message: string; cause?: { message: string; constraint?: string } });
    expect(err, 'expected the database to reject the statement').toBeDefined();
    expect(`${err!.message} ${err!.cause?.message ?? ''} ${err!.cause?.constraint ?? ''}`).toMatch(re);
  }

  async function assertJournalGapless() {
    const r = await rows(sql`SELECT min(position)::int AS lo, max(position)::int AS hi, count(*)::int AS n, (SELECT position FROM journal_head)::int AS head FROM certificate_journal`);
    const { lo, hi, n, head } = r[0] as { lo: number; hi: number; n: number; head: number };
    expect(lo).toBe(1);
    expect(hi).toBe(n);
    expect(head).toBe(n);
  }

  it('M-4 / N-3: approving 75 candidates issues exactly one certificate per eligible candidate', async () => {
    const payload = approval({ n: 75, unqualified: [3, 7, 11, 19, 42], overrides: { 42: { by: STATE.sub, reason: 'Practical retaken and verified' } } });
    await approve(payload);
    await drain(worker('w1'));
    const certs = await rows(sql`SELECT candidate_id, status, number, override_reason FROM certificates WHERE batch_id = ${payload.batchId}`);
    expect(certs).toHaveLength(71); // 70 qualified + 1 override
    expect(certs.every((c) => c.status === 'ACTIVE')).toBe(true);
    expect(new Set(certs.map((c) => c.number)).size).toBe(71);
    expect(certs.filter((c) => c.override_reason)).toHaveLength(1);
    const outcomes = await rows(sql`SELECT outcome, count(*)::int AS n FROM issuance_outcomes WHERE batch_id = ${payload.batchId} GROUP BY outcome ORDER BY outcome`);
    expect(outcomes).toEqual([{ outcome: 'ISSUED', n: 71 }, { outcome: 'SKIPPED_NOT_QUALIFIED', n: 4 }]);
    await assertJournalGapless();
  });

  it('N-3: an override without a reason does not issue a certificate', async () => {
    const payload = approval({ n: 1, unqualified: [0], overrides: { 0: { by: STATE.sub, reason: '' } } });
    await approve(payload);
    const certs = await rows(sql`SELECT 1 FROM certificates WHERE batch_id = ${payload.batchId}`);
    expect(certs).toHaveLength(0);
  });

  it('duplicate batch.approved (redelivery or republish with a new event id) creates nothing new', async () => {
    const payload = approval({ n: 5 });
    const e = await approve(payload);
    await approve(payload, e.eventId); // same event: inbox
    await approve(payload); // same payload, new event id: issuance key
    expect(await rows(sql`SELECT 1 FROM certificates WHERE batch_id = ${payload.batchId}`)).toHaveLength(5);
    await drain(worker('w-dup'));
  });

  it('M-5: the worker crashes halfway through 75; a new worker finishes with no gaps and no duplicates', async () => {
    const payload = approval({ n: 75 });
    await approve(payload);
    const faults = new FaultInjector();
    const crashing = worker('w-crash', { leaseMs: 400, faults });
    for (let i = 0; i < 3; i++) await crashing.runOnce(); // 30 done
    faults.arm('worker:after-upload'); // die after storing the PDF, before committing
    await expect(crashing.runOnce()).rejects.toBeInstanceOf(InjectedFault);
    const mid = await rows(sql`SELECT status, count(*)::int AS n FROM certificates WHERE batch_id = ${payload.batchId} GROUP BY status ORDER BY status`);
    expect(mid).toEqual([{ status: 'ACTIVE', n: 30 }, { status: 'PENDING', n: 45 }]);

    await sleep(500); // the dead worker's leases expire
    await drain(worker('w-restarted', { leaseMs: 400 }));
    const after = await rows(sql`SELECT status, count(*)::int AS n FROM certificates WHERE batch_id = ${payload.batchId} GROUP BY status`);
    expect(after).toEqual([{ status: 'ACTIVE', n: 75 }]);
    const journal = await rows(sql`SELECT certificate_id, count(*)::int AS n FROM certificate_journal j WHERE j.certificate_id IN (SELECT id FROM certificates WHERE batch_id = ${payload.batchId}) GROUP BY certificate_id`);
    expect(journal).toHaveLength(75);
    expect(journal.every((j) => j.n === 1)).toBe(true); // exactly one activation each
    await assertJournalGapless();
  });

  it('M-5: crashes at claim and inside the commit transaction also recover cleanly', async () => {
    const payload = approval({ n: 6 });
    await approve(payload);
    for (const point of ['worker:after-claim', 'worker:before-commit']) {
      const faults = new FaultInjector();
      faults.arm(point);
      await expect(worker(`w-${point}`, { leaseMs: 200, faults }).runOnce()).rejects.toBeInstanceOf(InjectedFault);
      await sleep(250);
    }
    await drain(worker('w-final', { leaseMs: 200 }));
    expect(await rows(sql`SELECT 1 FROM certificates WHERE batch_id = ${payload.batchId} AND status = 'ACTIVE'`)).toHaveLength(6);
    await assertJournalGapless();
  });

  it('T-5: a worker whose lease expired cannot commit after another worker reclaimed the job (fencing)', async () => {
    const payload = approval({ n: 1 });
    await approve(payload);
    const slow = worker('w-slow', { leaseMs: 200 });
    const [lease] = await slow.claim(1);
    expect(lease).toBeDefined();
    await sleep(300); // slow worker stalls past its lease
    const fast = worker('w-fast', { leaseMs: 60_000 });
    expect(await fast.runOnce()).toBe(1); // reclaims (token + 1) and completes
    await expect(slow.process(lease!)).rejects.toBeInstanceOf(StaleLeaseError);
    const j = await rows(sql`SELECT count(*)::int AS n FROM certificate_journal WHERE certificate_id = ${lease!.certificateId}`);
    expect(j[0]!.n).toBe(1);
  });

  it('N-2: the same candidate approved in two batches at once gets one certificate; later batches are skipped', async () => {
    const candidateId = randomUUID();
    const courseId = randomUUID();
    const [a, b] = [approval({ n: 1, candidateIds: [candidateId], courseId }), approval({ n: 1, candidateIds: [candidateId], courseId })];
    await Promise.all([approve(a), approve(b)]);
    await drain(worker('w-n2'));
    const certs = await rows(sql`SELECT status FROM certificates WHERE candidate_id = ${candidateId}`);
    expect(certs).toEqual([{ status: 'ACTIVE' }]);
    const c = approval({ n: 1, candidateIds: [candidateId], courseId });
    await approve(c);
    const out = await rows(sql`SELECT outcome FROM issuance_outcomes WHERE batch_id = ${c.batchId}`);
    expect(out).toEqual([{ outcome: 'SKIPPED_ALREADY_CERTIFIED' }]);
    // The database itself refuses a second ACTIVE certificate, whatever the application does.
    await expectPgError(
      db().execute(sql`INSERT INTO certificates (number, issuance_key, candidate_id, course_id, course_title, holder_name, centre_id, district_id, batch_id, revision_no, rule_version_id, rule_version, status)
                       VALUES ('SP-X-1', 'manual', ${candidateId}, ${courseId}, 't', 'n', 'c', 'd', ${randomUUID()}, 1, ${randomUUID()}, 1, 'ACTIVE')`),
      /certificates_one_active_uq/,
    );
  });

  async function issueOne(candidateId = randomUUID(), centreId = 'centre-a') {
    const p = approval({ n: 1, candidateIds: [candidateId], centreId });
    await approve(p);
    await drain(worker('w-one'));
    const [c] = await rows(sql`SELECT id, number FROM certificates WHERE batch_id = ${p.batchId}`);
    return { id: c!.id as string, number: c!.number as string, candidateId };
  }

  const candidate = (candidateId: string): Principal => ({ sub: `cand-${candidateId}`, role: 'CANDIDATE', name: 'C', candidateId });

  it('M-8: a correction creates a new valid certificate; the old one is superseded and points to it', async () => {
    const old = await issueOne();
    const ct = await tokenFor(candidate(old.candidateId));
    const req = await svc.call('POST', `/certificates/${old.id}/corrections`, { token: ct, body: { requestedName: 'Candidate Zero Fixed', reason: 'Spelling mistake in surname' } });
    expect(req.status).toBe(201);
    const dup = await svc.call('POST', `/certificates/${old.id}/corrections`, { token: ct, body: { requestedName: 'Other Name', reason: 'second request' } });
    expect(dup.body.error.code).toBe('CORRECTION_PENDING');

    const dec = await svc.call('POST', `/corrections/${req.body.id}/decision`, { token: stateToken, body: { approve: true, reason: 'Matches ID document' } });
    expect(dec.status).toBe(200);
    // Until the replacement PDF is ready, the old certificate stays the valid one.
    expect((await rows(sql`SELECT status FROM certificates WHERE id = ${old.id}`))[0]!.status).toBe('ACTIVE');
    await drain(worker('w-corr'));

    const [o] = await rows(sql`SELECT status, superseded_by_id FROM certificates WHERE id = ${old.id}`);
    const [n] = await rows(sql`SELECT id, status, holder_name, replaces_id, number FROM certificates WHERE id = ${dec.body.replacementCertificateId}`);
    expect(o).toMatchObject({ status: 'SUPERSEDED', superseded_by_id: n!.id });
    expect(n).toMatchObject({ status: 'ACTIVE', holder_name: 'Candidate Zero Fixed', replaces_id: old.id });
    const j = await rows(sql`SELECT position::int, type, certificate_id, snapshot->'supersededBy'->>'number' AS sb FROM certificate_journal WHERE certificate_id IN (${old.id}, ${n!.id}) ORDER BY position`);
    expect(j.map((x) => x.type)).toEqual(['activated', 'superseded', 'activated']);
    expect(j[2]!.position).toBe((j[1]!.position as number) + 1); // retire + activate are adjacent, same transaction
    expect(j[1]!.sb).toBe(n!.number);
    const corr = await rows(sql`SELECT status FROM corrections WHERE id = ${req.body.id}`);
    expect(corr[0]!.status).toBe('COMPLETED');
    // The candidate still sees both, with their states (nothing about the change is lost).
    const mine = await svc.call('GET', '/me/certificates', { token: ct });
    expect(mine.body.map((c: { status: string }) => c.status).sort()).toEqual(['ACTIVE', 'SUPERSEDED']);
  });

  it('T-9: a second replacement cannot start while one is in progress', async () => {
    const c = await issueOne();
    const ct = await tokenFor(candidate(c.candidateId));
    const r1 = await svc.call('POST', `/certificates/${c.id}/corrections`, { token: ct, body: { requestedName: 'First Fix', reason: 'Spelling' } });
    await svc.call('POST', `/corrections/${r1.body.id}/decision`, { token: stateToken, body: { approve: true, reason: 'ok verified' } });
    const r2 = await svc.call('POST', `/certificates/${c.id}/corrections`, { token: ct, body: { requestedName: 'Second Fix', reason: 'Spelling again' } });
    expect(r2.status).toBe(201);
    const d2 = await svc.call('POST', `/corrections/${r2.body.id}/decision`, { token: stateToken, body: { approve: true, reason: 'ok verified' } });
    expect(d2.body.error.code).toBe('REPLACEMENT_IN_PROGRESS');
    await drain(worker('w-t9'));
    const active = await rows(sql`SELECT count(*)::int AS n FROM certificates WHERE candidate_id = ${c.candidateId} AND status = 'ACTIVE'`);
    expect(active[0]!.n).toBe(1);
  });

  it('revoking a certificate while its replacement is pending voids the replacement (never two valid, never resurrected)', async () => {
    const c = await issueOne();
    const ct = await tokenFor(candidate(c.candidateId));
    const r = await svc.call('POST', `/certificates/${c.id}/corrections`, { token: ct, body: { requestedName: 'Some Body', reason: 'Spelling' } });
    const d = await svc.call('POST', `/corrections/${r.body.id}/decision`, { token: stateToken, body: { approve: true, reason: 'ok verified' } });
    const rev = await svc.call('POST', `/certificates/${c.id}/revoke`, { token: stateToken, body: { reason: 'Fraudulent attendance' } });
    expect(rev.body.status).toBe('REVOKED');
    await drain(worker('w-rv'));
    const states = await rows(sql`SELECT id, status FROM certificates WHERE candidate_id = ${c.candidateId}`);
    expect(Object.fromEntries(states.map((s) => [s.id, s.status]))).toEqual({ [c.id]: 'REVOKED', [d.body.replacementCertificateId]: 'VOID' });
    expect((await svc.call('POST', `/certificates/${c.id}/revoke`, { token: stateToken, body: { reason: 'again again' } })).body.error.code).toBe('NOT_ACTIVE');
  });

  it('the journal stays gapless and commit-ordered under concurrent lifecycle changes', async () => {
    const certs = await Promise.all(Array.from({ length: 15 }, () => issueOne()));
    await Promise.all(certs.map((c) => svc.call('POST', `/certificates/${c.id}/revoke`, { token: stateToken, body: { reason: 'bulk revoke test' } })));
    await assertJournalGapless();
  });

  it('the journal is append-only, enforced by the database', async () => {
    await expectPgError(db().execute(sql`UPDATE certificate_journal SET type = 'activated' WHERE position = 1`), /append-only/);
    await expectPgError(db().execute(sql`DELETE FROM certificate_journal WHERE position = 1`), /append-only/);
  });

  it('journal API: pages, head and digest are consistent with the registry; requires the internal token', async () => {
    expect((await svc.call('GET', '/internal/journal?after=0')).status).toBe(403);
    const page = await svc.call('GET', '/internal/journal?after=0&limit=5', { headers: { 'x-internal-token': INTERNAL } });
    expect(page.body.events.map((e: { position: number }) => e.position)).toEqual([1, 2, 3, 4, 5]);
    const d = await svc.call('GET', `/internal/journal/digest?upto=${page.body.head}`, { headers: { 'x-internal-token': INTERNAL } });
    expect(d.body.registryConsistent).toBe(true);
  });

  it('N-6: downloads need authorization, links expire and cannot be forged', async () => {
    const mine = await issueOne(randomUUID(), 'centre-a');
    const other = await issueOne(randomUUID(), 'centre-b');
    const ct = await tokenFor(candidate(mine.candidateId));
    expect((await svc.call('POST', `/certificates/${other.id}/download-link`, { token: ct })).status).toBe(404);
    expect((await svc.call('GET', `/certificates/${other.id}`, { token: await tokenFor(CENTRE_A) })).status).toBe(404);
    expect((await svc.call('GET', `/certificates/${other.id}`, { token: await tokenFor(CENTRE_B) })).status).toBe(200);
    const link = await svc.call('POST', `/certificates/${mine.id}/download-link`, { token: ct });
    const ok = await fetch(`${svc.url}/downloads/${link.body.token}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('application/pdf');
    expect((await ok.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    // Forge: swap the certificate id inside the token.
    const [, exp, sig] = Buffer.from(link.body.token, 'base64url').toString().split('.');
    const forged = Buffer.from(`${other.id}.${exp}.${sig}`).toString('base64url');
    expect((await fetch(`${svc.url}/downloads/${forged}`)).status).toBe(404);
    // Expired.
    const { hmacHex } = await import('@skillpass/shared');
    const past = Math.floor(Date.now() / 1000) - 10;
    const expired = Buffer.from(`${mine.id}.${past}.${hmacHex('dl-secret', `${mine.id}.${past}`)}`).toString('base64url');
    expect((await fetch(`${svc.url}/downloads/${expired}`)).status).toBe(403);
  });

  it('the PDF is deterministic (a re-run after a crash stores identical bytes)', async () => {
    const { renderCertificatePdf } = await import('../../src/pdf.js');
    const input = { number: 'SP-2026-AAAA-BBBB-CCCC', holderName: 'Asha Kumar', courseTitle: 'Solar', issuedAt: new Date('2026-11-01T10:00:00Z'), ruleVersion: 2 };
    const [a, b] = await Promise.all([renderCertificatePdf(input, 'http://v'), renderCertificatePdf(input, 'http://v')]);
    expect(a.equals(b)).toBe(true);
    expect(a.subarray(0, 5).toString()).toBe('%PDF-');
    expect(a.toString('latin1').match(/\/Type \/Page[^s]/g)).toHaveLength(1); // one A4 page
  });
});
