import type { RequestHandler } from 'express';
import { z } from 'zod';
import {
  authenticate,
  createHttpApp,
  deadLetterWriter,
  forbidden,
  handleOnce,
  parse,
  principal,
  requireRole,
  safeEqual,
  type EventEnvelope,
  type ServiceContext,
  type ServiceParts,
} from '@skillpass/shared';
import { CertificateService, type BatchApproved } from './certificates.js';
import { journalDigest, readJournal } from './journal.js';
import type { ObjectStore } from './storage.js';
import { IssuanceWorker } from './worker.js';

const CONSUMER = 'certificate';

export interface CertificateOptions {
  store: ObjectStore;
  downloadSecret: string;
  internalToken: string;
  verifyBaseUrl: string;
  workerId: string;
  leaseMs?: number;
  testDelayMs?: number;
  runWorker?: boolean;
}

/** Service-to-service endpoints: not routed by the gateway, and require a shared secret. */
export function internalOnly(token: string): RequestHandler {
  return (req, _res, next) => {
    const given = req.headers['x-internal-token'];
    if (typeof given !== 'string' || !safeEqual(given, token)) return next(forbidden('internal endpoint'));
    next();
  };
}

export async function buildCertificate(ctx: ServiceContext, o: CertificateOptions): Promise<ServiceParts & { service: CertificateService; worker: IssuanceWorker }> {
  const { database, log, bus, relay } = ctx;
  const service = new CertificateService(database.db, o.downloadSecret, () => relay.kick());
  const worker = new IssuanceWorker(database.db, o.store, log, {
    workerId: o.workerId,
    leaseMs: o.leaseMs,
    testDelayMs: o.testDelayMs,
    verifyBaseUrl: o.verifyBaseUrl,
    faults: ctx.faults,
    onCommit: () => relay.kick(),
  });
  const app = createHttpApp(log);
  const auth = authenticate(ctx.publicKey);
  const uuid = z.string().uuid();
  const internal = internalOnly(o.internalToken);

  app.get('/me/certificates', auth, requireRole('CANDIDATE'), async (req, res) => {
    res.json(await service.listMine(principal(req)));
  });
  app.get('/certificates/:id', auth, async (req, res) => {
    res.json(await service.get(principal(req), parse(uuid, req.params.id)));
  });
  app.get('/batches/:batchId/issuance', auth, async (req, res) => {
    res.json(await service.listForBatch(principal(req), parse(uuid, req.params.batchId)));
  });
  app.post('/certificates/:id/revoke', auth, requireRole('STATE'), async (req, res) => {
    const body = parse(z.object({ reason: z.string().min(5).max(1000) }), req.body);
    res.json(await service.revoke(principal(req), parse(uuid, req.params.id), body.reason));
  });
  app.post('/certificates/:id/download-link', auth, async (req, res) => {
    res.json(await service.downloadLink(principal(req), parse(uuid, req.params.id)));
  });
  app.get('/downloads/:token', async (req, res) => {
    const { key, number } = await service.resolveDownload(String(req.params.token).slice(0, 512));
    const pdf = await o.store.get(key);
    res.setHeader('content-type', 'application/pdf');
    res.setHeader('content-disposition', `attachment; filename="${number}.pdf"`);
    res.setHeader('cache-control', 'private, no-store');
    res.send(pdf);
  });
  app.post('/certificates/:id/corrections', auth, requireRole('CANDIDATE'), async (req, res) => {
    const body = parse(z.object({ requestedName: z.string().min(2).max(100), reason: z.string().min(5).max(1000) }), req.body);
    res.status(201).json(await service.requestCorrection(principal(req), parse(uuid, req.params.id), body));
  });
  app.get('/corrections', auth, async (req, res) => {
    res.json(await service.listCorrections(principal(req), typeof req.query.status === 'string' ? req.query.status : undefined));
  });
  app.post('/corrections/:id/decision', auth, requireRole('STATE'), async (req, res) => {
    const body = parse(z.object({ approve: z.boolean(), reason: z.string().min(5).max(1000) }), req.body);
    res.json(await service.decideCorrection(principal(req), parse(uuid, req.params.id), body));
  });
  app.get('/stuck', auth, requireRole('STATE'), async (_req, res) => {
    res.json(await service.stuck());
  });

  // ---- journal API used by verification for catch-up, freshness and rebuild
  app.get('/internal/journal', internal, async (req, res) => {
    const after = parse(z.coerce.number().int().min(0), req.query.after ?? 0);
    const limit = parse(z.coerce.number().int().min(1).max(1000), req.query.limit ?? 500);
    res.json(await readJournal(database.db, after, limit));
  });
  // Authoritative status straight from the registry (verification's `consistency=strong` mode).
  app.post('/internal/certificates/status', internal, async (req, res) => {
    const body = parse(z.object({ numbers: z.array(z.string().max(40)).min(1).max(1000) }), req.body);
    res.json(await service.registryStatus(body.numbers));
  });
  app.get('/internal/journal/digest', internal, async (req, res) => {
    const upto = parse(z.coerce.number().int().min(0), req.query.upto);
    res.json(await journalDigest(database.db, upto));
  });

  const deadLetter = deadLetterWriter(database.db, CONSUMER);
  return {
    app,
    service,
    worker,
    start() {
      bus.consume({ durable: CONSUMER, stream: 'WORKFLOW', subjects: ['sp.workflow.batch.approved'] }, async (e) => {
        if (await handleOnce(database.db, CONSUMER, e, (tx) => service.onBatchApproved(tx, e as EventEnvelope<BatchApproved>))) worker.kick();
      }, deadLetter);
      if (o.runWorker !== false) worker.start();
    },
    async stop() {
      await worker.stop();
    },
  };
}
