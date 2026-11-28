import express from 'express';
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
import { IntakeService, type WorkflowStatusPayload } from './intake.js';
import { MAX_UPLOAD_BYTES } from './csv.js';

const CONSUMER = 'intake';

export async function buildIntake(ctx: ServiceContext, opts: { pepper: string }): Promise<ServiceParts & { service: IntakeService }> {
  const { database, log, bus, relay } = ctx;
  const service = new IntakeService(database.db, opts.pepper, () => relay.kick());
  const app = createHttpApp(log);
  const auth = authenticate(ctx.publicKey);
  const uuid = z.string().uuid();

  app.get('/courses', auth, async (_req, res) => {
    res.json(await service.listCourses());
  });
  app.post('/courses', auth, requireRole('STATE'), async (req, res) => {
    const body = parse(z.object({ code: z.string().regex(/^[A-Z0-9-]{2,20}$/), title: z.string().min(3).max(120), rules: z.unknown(), note: z.string().max(500).optional() }), req.body);
    res.status(201).json(await service.createCourse(principal(req), body));
  });
  app.get('/courses/:id/rules', auth, async (req, res) => {
    res.json(await service.listRuleVersions(parse(uuid, req.params.id)));
  });
  app.post('/courses/:id/rules', auth, requireRole('STATE'), async (req, res) => {
    const body = parse(z.object({ rules: z.unknown(), note: z.string().max(500).optional() }), req.body);
    res.status(201).json(await service.addRuleVersion(principal(req), parse(uuid, req.params.id), body));
  });

  app.get('/batches', auth, async (req, res) => {
    res.json(await service.listBatches(principal(req)));
  });
  app.post('/batches', auth, requireRole('CENTRE'), async (req, res) => {
    const body = parse(z.object({ courseId: uuid, title: z.string().min(3).max(120) }), req.body);
    res.status(201).json(await service.createBatch(principal(req), body));
  });
  app.get('/batches/:id', auth, async (req, res) => {
    res.json(await service.getBatch(principal(req), parse(uuid, req.params.id)));
  });
  app.post(
    '/batches/:id/candidates',
    auth,
    requireRole('CENTRE'),
    express.text({ type: ['text/csv', 'text/plain', 'application/csv'], limit: MAX_UPLOAD_BYTES }),
    async (req, res) => {
      if (typeof req.body !== 'string') {
        res.status(415).json({ error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Send the CSV with Content-Type: text/csv' } });
        return;
      }
      res.json(await service.uploadCandidates(principal(req), parse(uuid, req.params.id), req.body));
    },
  );
  app.post('/batches/:id/submit', auth, requireRole('CENTRE'), async (req, res) => {
    res.json(await service.submit(principal(req), parse(uuid, req.params.id)));
  });
  app.post('/batches/:id/revisions', auth, requireRole('CENTRE'), async (req, res) => {
    res.status(201).json(await service.createRevision(principal(req), parse(uuid, req.params.id)));
  });

  const deadLetter = deadLetterWriter(database.db, CONSUMER);
  return {
    app,
    service,
    start() {
      bus.consume({ durable: CONSUMER, stream: 'WORKFLOW', subjects: ['sp.workflow.revision.status_changed'] }, async (e) => {
        await handleOnce(database.db, CONSUMER, e, (tx) => service.applyWorkflowStatus(tx, e as EventEnvelope<WorkflowStatusPayload>));
      }, deadLetter);
      bus.consume({ durable: CONSUMER, stream: 'CERT', subjects: ['sp.cert.journal.>'] }, async (e) => {
        await handleOnce(database.db, CONSUMER, e, (tx) => service.applyCertificateJournal(tx, e as never));
      }, deadLetter);
    },
  };
}
