import express from 'express';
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
import { Dispatcher, type NotifyConfig } from './dispatcher.js';
import type { Channel, MessagingProvider } from './provider-client.js';

const CONSUMER = 'notification';

export async function buildNotification(
  ctx: ServiceContext,
  o: { providers: Record<Channel, MessagingProvider>; config: NotifyConfig; workerId: string; pollMs?: number; runDispatcher?: boolean },
): Promise<ServiceParts & { dispatcher: Dispatcher }> {
  const { database, log, bus, relay } = ctx;
  const dispatcher = new Dispatcher(database.db, o.providers, o.config, log, o.workerId, () => relay.kick());
  const app = createHttpApp(log);
  const auth = authenticate(ctx.publicKey);
  const uuid = z.string().uuid();

  // Provider delivery receipts. Authenticated with a shared token in the callback URL
  // (real providers sign callbacks; the stand-ins do not).
  app.post('/callbacks/:channel', express.json({ limit: '16kb' }), async (req, res) => {
    const channel = req.params.channel as Channel;
    if (channel !== 'whatsapp' && channel !== 'sms') {
      res.status(404).end();
      return;
    }
    if (typeof req.query.token !== 'string' || !safeEqual(req.query.token, o.config.callbackToken)) throw forbidden('bad callback token');
    const body = parse(
      z.object({ clientRef: z.string().max(200), providerMessageId: z.string().max(200).optional(), status: z.enum(['ACCEPTED', 'SENT', 'DELIVERED', 'FAILED', 'EXPIRED']), occurredAt: z.string().optional() }),
      req.body,
    );
    res.json({ result: await dispatcher.onReceipt(channel, body) });
  });

  app.get('/certificates/:id/delivery', auth, requireRole('STATE', 'CANDIDATE'), async (req, res) => {
    const r = await dispatcher.forCertificate(parse(uuid, req.params.id));
    const p = principal(req);
    if (!r || (p.role === 'CANDIDATE' && r.delivery.candidateId !== p.candidateId)) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Delivery not found' } });
      return;
    }
    res.json(r);
  });
  app.get('/stuck', auth, requireRole('STATE'), async (_req, res) => {
    res.json(await dispatcher.stuck());
  });
  app.post('/deliveries/:id/resend', auth, requireRole('STATE'), async (req, res) => {
    res.json({ resent: await dispatcher.resend(parse(uuid, req.params.id)) });
  });

  const deadLetter = deadLetterWriter(database.db, CONSUMER);
  let stopped = false;
  let loop: Promise<void> | undefined;
  return {
    app,
    dispatcher,
    start() {
      bus.consume({ durable: CONSUMER, stream: 'CERT', subjects: ['sp.cert.journal.activated'] }, async (e) => {
        await handleOnce(database.db, CONSUMER, e, (tx) => dispatcher.onCertificateActivated(tx, e as EventEnvelope<never>));
      }, deadLetter);
      bus.consume({ durable: CONSUMER, stream: 'INTAKE', subjects: ['sp.intake.candidate.upserted'] }, async (e) => {
        await handleOnce(database.db, CONSUMER, e, (tx) => dispatcher.onCandidateUpserted(tx, e as EventEnvelope<never>));
      }, deadLetter);
      if (o.runDispatcher !== false) {
        loop = (async () => {
          while (!stopped) {
            let n = 0;
            try {
              n = await dispatcher.runOnce();
            } catch (err) {
              log.error({ err: String(err) }, 'dispatcher loop error');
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
