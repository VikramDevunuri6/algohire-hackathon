import type { RequestHandler } from 'express';
import type { Subscription } from 'nats';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AdvisoryLeader,
  createHttpApp,
  deadLetterWriter,
  forbidden,
  handleOnce,
  parse,
  safeEqual,
  type EventEnvelope,
  type Redis,
  type ServiceContext,
  type ServiceParts,
} from '@skillpass/shared';
import { VerifyCache } from './cache.js';
import { Projector, type JournalEntry, type JournalSnapshot, type JournalSource } from './projector.js';
import { RateLimiter, Semaphore } from './ratelimit.js';
import { Verifier } from './verifier.js';

const CONSUMER = 'verification';
export const PROJECTOR_LOCK = 727_100;

export interface VerificationOptions {
  journal: JournalSource;
  redis?: Redis;
  internalToken: string;
  role?: 'public' | 'partner' | 'all';
  runProjector?: boolean;
  freshnessBudgetMs?: number;
  pollMs?: number;
  cacheTtlMs?: number;
  replicasHint?: number;
  publicLimit?: { capacity: number; refillPerSec: number };
  maxBulk?: number;
  degradedMaxBulk?: number;
  publicConcurrency?: number;
  partnerConcurrency?: number;
}

export async function buildVerification(ctx: ServiceContext, o: VerificationOptions): Promise<ServiceParts & { verifier: Verifier; projector: Projector; leader: AdvisoryLeader; syncNow: () => Promise<void> }> {
  const { database, log, bus } = ctx;
  const cache = o.redis ? new VerifyCache(o.redis, o.cacheTtlMs ?? 10_000) : undefined;
  const verifier = new Verifier(database.db, cache, o.freshnessBudgetMs ?? 30_000, Date.now, o.journal);
  const projector = new Projector(database.db, o.journal, log, cache);
  const limiter = new RateLimiter(o.redis, o.replicasHint ?? 2);
  const role = o.role ?? 'all';
  const maxBulk = o.maxBulk ?? 1_000;
  const degradedMaxBulk = o.degradedMaxBulk ?? 100;
  const publicLimit = o.publicLimit ?? { capacity: 30, refillPerSec: 1 };
  const publicSlots = new Semaphore(o.publicConcurrency ?? 32);
  const partnerSlots = new Semaphore(o.partnerConcurrency ?? 8);
  const app = createHttpApp(log, { jsonLimit: '256kb' });

  const internal: RequestHandler = (req, _res, next) => {
    const t = req.headers['x-internal-token'];
    if (typeof t !== 'string' || !safeEqual(t, o.internalToken)) return next(forbidden('internal endpoint'));
    next();
  };

  const busy = (res: Parameters<RequestHandler>[1]) => {
    res.setHeader('retry-after', '1');
    res.status(503).json({ error: { code: 'BUSY', message: 'Too many concurrent requests, retry shortly' } });
  };

  if (role !== 'partner') {
    app.get('/public/verify/:number', async (req, res) => {
      const release = publicSlots.tryAcquire();
      if (!release) return busy(res);
      try {
        const decision = await limiter.take(`ip:${req.ip}`, publicLimit, 1);
        if (!decision.allowed) {
          res.setHeader('retry-after', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
          res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many checks from this address' } });
          return;
        }
        const number = String(req.params.number).trim().toUpperCase().slice(0, 40);
        try {
          const strong = req.query.consistency === 'strong';
          const { results, freshness } = await verifier.verify([{ number }], { strong });
          const r = results[0]!;
          if (r.status === 'UNVERIFIABLE') res.setHeader('retry-after', String(r.retryAfterSeconds ?? 10));
          res.setHeader('cache-control', 'no-store');
          res.json({ ...r, checkedAt: new Date().toISOString(), dataAsOf: freshness.freshAsOf });
        } catch (err) {
          log.warn({ err: String(err) }, 'verification store unavailable');
          res.setHeader('retry-after', '10');
          res.status(503).json({ number, status: 'UNVERIFIABLE', retryAfterSeconds: 10 });
        }
      } finally {
        release();
      }
    });
  }

  if (role !== 'public') {
    const bodySchema = z.object({
      certificates: z
        .array(z.object({ number: z.string().min(1).max(40), name: z.string().min(1).max(120).optional() }))
        .min(1)
        .max(maxBulk),
    });
    app.post('/partner/v1/verify', async (req, res) => {
      const partner = await verifier.authenticatePartner(req.header('x-api-key')).catch(() => null);
      if (!partner) {
        res.status(401).json({ error: { code: 'INVALID_API_KEY', message: 'Missing, invalid or revoked API key' } });
        return;
      }
      const body = parse(bodySchema, req.body);
      const cost = body.certificates.length;
      const decision = await limiter.take(`partner:${partner.keyId}`, { capacity: partner.burst, refillPerSec: partner.ratePerSec }, cost);
      if (decision.degraded && cost > degradedMaxBulk) {
        res.setHeader('retry-after', '5');
        res.status(429).json({ error: { code: 'DEGRADED_LIMIT', message: `Rate limiting is degraded; send at most ${degradedMaxBulk} numbers per request for now` } });
        return;
      }
      if (!decision.allowed) {
        res.setHeader('retry-after', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
        res.status(429).json({ error: { code: 'RATE_LIMITED', message: `This request needs ${cost} lookups; quota exhausted`, retryAfterMs: decision.retryAfterMs } });
        return;
      }
      const release = partnerSlots.tryAcquire();
      if (!release) return busy(res);
      try {
        const items = body.certificates.map((c) => ({ number: c.number.trim().toUpperCase(), name: c.name }));
        const strong = req.query.consistency === 'strong';
        const { results, found, freshness } = await verifier.verify(items, { strong });
        await verifier.recordPartnerChecks(partner.partnerId, found).catch((err) => log.error({ err: String(err) }, 'failed to record partner checks'));
        res.setHeader('x-ratelimit-remaining', String(decision.remaining));
        res.setHeader('cache-control', 'no-store');
        res.json({ results, checkedAt: new Date().toISOString(), dataAsOf: freshness.freshAsOf });
      } catch (err) {
        log.warn({ err: String(err) }, 'verification store unavailable');
        res.setHeader('retry-after', '10');
        res.status(503).json({ results: body.certificates.map((c) => ({ number: c.number, status: 'UNVERIFIABLE', retryAfterSeconds: 10 })) });
      } finally {
        release();
      }
    });
  }

  // Only the advisory-lock leader runs the projector; `tick` is defined below and first runs on start().
  const leader: AdvisoryLeader = new AdvisoryLeader(database.pool, PROJECTOR_LOCK, log, (isLeader) => {
    clearTimeout(loopTimer);
    if (isLeader) void tick();
  });
  app.get('/internal/projection/status', internal, async (_req, res) => {
    verifier.invalidateFreshnessCache(); // ops view: always read the current state
    const f = await verifier.freshness();
    const s = await database.db.execute(sql`SELECT rebuild_requested_at, rebuilding_generation, last_rebuild FROM projection_state WHERE id = 1`);
    res.json({ ...f, leader: leader.leader, ...s.rows[0] });
  });
  app.post('/internal/projection/rebuild', internal, async (_req, res) => {
    await database.db.execute(sql`UPDATE projection_state SET rebuild_requested_at = now() WHERE id = 1 AND rebuild_requested_at IS NULL`);
    res.status(202).json({ accepted: true });
  });

  // ---- projector: only the advisory-lock leader runs it
  let loopTimer: NodeJS.Timeout | undefined;
  let sub: Subscription | undefined;
  let rebuilding = false;
  let stopped = false;
  const syncNow = async () => {
    await projector.syncLive();
    verifier.invalidateFreshnessCache();
  };
  const tick = async () => {
    if (stopped || !leader.leader) return;
    try {
      const req = await database.db.execute(sql`SELECT rebuild_requested_at FROM projection_state WHERE id = 1`);
      if (req.rows[0]?.rebuild_requested_at && !rebuilding) {
        rebuilding = true;
        projector
          .rebuild()
          .catch(async (err) => {
            log.error({ err: String(err) }, 'rebuild failed');
            await database.db.execute(sql`UPDATE projection_state SET rebuild_requested_at = NULL, rebuilding_generation = NULL, last_rebuild = ${JSON.stringify({ ok: false, error: String(err), at: new Date().toISOString() })}::jsonb WHERE id = 1`);
          })
          .finally(() => {
            rebuilding = false;
            verifier.invalidateFreshnessCache(); // pick up the swapped generation immediately
          });
      }
      await syncNow();
    } catch (err) {
      log.warn({ err: String(err) }, 'projector catch-up failed (freshness will age)');
    }
    if (!stopped && leader.leader) loopTimer = setTimeout(tick, o.pollMs ?? 1_000);
  };

  const deadLetter = deadLetterWriter(database.db, CONSUMER);
  return {
    app,
    verifier,
    projector,
    leader,
    syncNow,
    readiness: [{ name: 'fresh', check: async () => (await verifier.freshness()).fresh, critical: false }],
    start() {
      bus.consume({ durable: CONSUMER, stream: 'PARTNER', subjects: ['sp.partner.key.changed'] }, async (e) => {
        await handleOnce(database.db, CONSUMER, e, (tx) => verifier.onPartnerKeyChanged(tx, (e as EventEnvelope<never>).payload));
      }, deadLetter);
      if (o.runProjector !== false) {
        leader.start();
        // Low-latency path: a plain (non-durable) subscription; durability comes from the journal poll.
        sub = bus.nc.subscribe(bus.subject('sp.cert.journal.>'));
        void (async () => {
          for await (const m of sub!) {
            if (!leader.leader) continue;
            try {
              const env = JSON.parse(m.string()) as EventEnvelope<JournalSnapshot>;
              const entry: JournalEntry = { position: env.position!, certificateId: env.aggregateId, version: env.aggregateVersion, type: env.type, snapshot: env.payload };
              await projector.onNudge(entry);
            } catch (err) {
              log.debug({ err: String(err) }, 'nudge ignored; the poll will catch up');
            }
          }
        })();
      }
    },
    async stop() {
      stopped = true;
      clearTimeout(loopTimer);
      sub?.unsubscribe();
      await leader.stop();
    },
  };
}
