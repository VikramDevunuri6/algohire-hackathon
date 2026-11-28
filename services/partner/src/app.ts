import { z } from 'zod';
import {
  authenticate,
  createHttpApp,
  deadLetterWriter,
  handleOnce,
  parse,
  requireRole,
  type EventEnvelope,
  type ServiceContext,
  type ServiceParts,
} from '@skillpass/shared';
import { PartnerService, type PartnerConfig } from './partner.js';

const CONSUMER = 'partner';

export async function buildPartner(ctx: ServiceContext, o: { config: PartnerConfig; pollMs?: number; runSender?: boolean }): Promise<ServiceParts & { service: PartnerService }> {
  const { database, log, bus, relay } = ctx;
  const service = new PartnerService(database.db, o.config, log, () => relay.kick());
  const app = createHttpApp(log);
  const auth = authenticate(ctx.publicKey);
  const stateOnly = [auth, requireRole('STATE')];
  const uuid = z.string().uuid();

  app.get('/', ...stateOnly, async (_req, res) => {
    res.json(await service.listPartners());
  });
  app.post('/', ...stateOnly, async (req, res) => {
    const body = parse(z.object({ name: z.string().min(2).max(120), webhookUrl: z.string().url().max(500).optional() }), req.body);
    res.status(201).json(await service.createPartner(body));
  });
  app.post('/:id/keys', ...stateOnly, async (req, res) => {
    const body = parse(z.object({ ratePerSec: z.number().int().min(1).max(10_000).optional(), burst: z.number().int().min(1).max(100_000).optional() }), req.body ?? {});
    res.status(201).json(await service.issueKey(parse(uuid, req.params.id), body));
  });
  app.delete('/:id/keys/:keyId', ...stateOnly, async (req, res) => {
    res.json(await service.revokeKey(parse(uuid, req.params.id), parse(z.string().max(64), req.params.keyId)));
  });
  app.get('/webhooks', ...stateOnly, async (req, res) => {
    res.json(await service.listWebhookJobs({ partnerId: typeof req.query.partnerId === 'string' ? req.query.partnerId : undefined, status: typeof req.query.status === 'string' ? req.query.status : undefined }));
  });
  app.post('/webhooks/:jobId/redeliver', ...stateOnly, async (req, res) => {
    res.json(await service.redeliver(parse(uuid, req.params.jobId)));
  });

  const deadLetter = deadLetterWriter(database.db, CONSUMER);
  let stopped = false;
  let loop: Promise<void> | undefined;
  return {
    app,
    service,
    start() {
      bus.consume({ durable: CONSUMER, stream: 'CERT', subjects: ['sp.cert.journal.>'] }, async (e) => {
        await handleOnce(database.db, CONSUMER, e, (tx) => service.onJournal(tx, e as EventEnvelope<never>));
      }, deadLetter);
      bus.consume({ durable: CONSUMER, stream: 'VERIFY', subjects: ['sp.verify.partner.checked'] }, async (e) => {
        await handleOnce(database.db, CONSUMER, e, (tx) => service.onPartnerChecked(tx, e as EventEnvelope<never>));
      }, deadLetter);
      if (o.runSender !== false) {
        loop = (async () => {
          while (!stopped) {
            let n = 0;
            try {
              n = await service.runOnce();
            } catch (err) {
              log.error({ err: String(err) }, 'webhook sender loop error');
            }
            if (n === 0) await new Promise((r) => setTimeout(r, o.pollMs ?? 500));
          }
        })();
      }
    },
    async stop() {
      stopped = true;
      await loop;
    },
  };
}
