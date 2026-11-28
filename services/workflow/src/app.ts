import { z } from 'zod';
import {
  authenticate,
  createHttpApp,
  deadLetterWriter,
  handleOnce,
  parse,
  principal,
  requireRole,
  type EventEnvelope,
  type ServiceContext,
  type ServiceParts,
} from '@skillpass/shared';
import { EventStream } from './stream.js';
import { DEFAULT_CONFIG, WorkflowService, type RevisionSubmitted, type WorkflowConfig } from './workflow.js';

const CONSUMER = 'workflow';

export async function buildWorkflow(
  ctx: ServiceContext,
  opts: { config?: WorkflowConfig; sweepIntervalMs?: number } = {},
): Promise<ServiceParts & { service: WorkflowService; stream: EventStream }> {
  const { database, log, bus, relay } = ctx;
  const service = new WorkflowService(database.db, opts.config ?? DEFAULT_CONFIG, () => relay.kick());
  const app = createHttpApp(log);
  const auth = authenticate(ctx.publicKey);
  const uuid = z.string().uuid();
  const stream = new EventStream(bus, log);

  // Live updates for every role (SSE). EventSource cannot send headers, hence the query token.
  app.get('/stream', authenticate(ctx.publicKey, { allowQueryToken: true }), stream.handler);

  app.get('/queue', auth, async (req, res) => {
    res.json(await service.queue(principal(req)));
  });
  app.get('/stuck', auth, requireRole('STATE'), async (_req, res) => {
    res.json(await service.stuck());
  });
  app.get('/batches/:batchId/history', auth, async (req, res) => {
    res.json(await service.history(principal(req), parse(uuid, req.params.batchId)));
  });
  app.get('/stages/:id', auth, async (req, res) => {
    res.json(await service.getStage(principal(req), parse(uuid, req.params.id)));
  });
  app.post('/stages/:id/decisions', auth, requireRole('DISTRICT_OFFICER', 'QUALITY', 'STATE'), async (req, res) => {
    const body = parse(
      z.object({
        decision: z.enum(['APPROVE', 'RETURN', 'REJECT']),
        reason: z.string().max(1000).optional(),
        onBehalfOf: z.string().max(100).optional(),
        overrides: z.array(z.object({ candidateId: uuid, reason: z.string().max(1000) })).max(2000).optional(),
      }),
      req.body,
    );
    res.json(await service.decide(principal(req), parse(uuid, req.params.id), body));
  });
  app.get('/officers', auth, async (req, res) => {
    res.json(await service.listOfficers(principal(req)));
  });
  app.get('/delegations', auth, async (req, res) => {
    res.json(await service.listDelegations(principal(req)));
  });
  app.post('/delegations', auth, requireRole('DISTRICT_OFFICER'), async (req, res) => {
    const body = parse(z.object({ delegateId: z.string().min(1).max(100), startsAt: z.string().datetime().optional(), endsAt: z.string().datetime() }), req.body);
    res.status(201).json(await service.createDelegation(principal(req), body));
  });
  app.delete('/delegations/:id', auth, async (req, res) => {
    res.json(await service.revokeDelegation(principal(req), parse(uuid, req.params.id)));
  });

  const deadLetter = deadLetterWriter(database.db, CONSUMER);
  let sweepTimer: NodeJS.Timeout | undefined;
  return {
    app,
    service,
    stream,
    start() {
      stream.start();
      bus.consume({ durable: CONSUMER, stream: 'INTAKE', subjects: ['sp.intake.revision.submitted'] }, async (e) => {
        if (await handleOnce(database.db, CONSUMER, e, (tx) => service.onRevisionSubmitted(tx, e as EventEnvelope<RevisionSubmitted>))) relay.kick();
      }, deadLetter);
      bus.consume({ durable: CONSUMER, stream: 'IDENTITY', subjects: ['sp.identity.user.upserted'] }, async (e) => {
        await handleOnce(database.db, CONSUMER, e, (tx) => service.onOfficerUpserted(tx, e as never));
      }, deadLetter);
      const interval = opts.sweepIntervalMs ?? 30_000;
      if (interval > 0) {
        const tick = async () => {
          try {
            const n = await service.sweepOverdue();
            if (n) log.info({ handled: n }, 'SLA sweep handled overdue stages');
          } catch (err) {
            log.warn({ err: String(err) }, 'SLA sweep failed');
          }
          sweepTimer = setTimeout(tick, interval);
        };
        sweepTimer = setTimeout(tick, interval);
      }
    },
    async stop() {
      clearTimeout(sweepTimer);
      stream.stop();
    },
  };
}
