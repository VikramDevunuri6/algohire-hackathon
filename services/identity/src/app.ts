import { z } from 'zod';
import type { CryptoKey } from '@skillpass/shared';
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
import { DEFAULT_IDENTITY_CONFIG, IdentityService, type OtpSender } from './identity.js';

const CONSUMER = 'identity';

export async function buildIdentity(
  ctx: ServiceContext,
  o: { signingKey: CryptoKey; otp: OtpSender; otpSecret: string; seed?: (svc: IdentityService) => Promise<void>; demoMode?: boolean },
): Promise<ServiceParts & { service: IdentityService }> {
  const { database, log, bus, relay } = ctx;
  const service = new IdentityService(database.db, o.signingKey, o.otp, { ...DEFAULT_IDENTITY_CONFIG, otpSecret: o.otpSecret }, log, () => relay.kick());
  const app = createHttpApp(log, { jsonLimit: '16kb' });
  const auth = authenticate(ctx.publicKey);

  app.post('/auth/login', async (req, res) => {
    const body = parse(z.object({ username: z.string().min(1).max(100), password: z.string().min(1).max(200) }), req.body);
    res.json(await service.login(body.username, body.password));
  });
  app.post('/auth/candidate/otp', async (req, res) => {
    const body = parse(z.object({ phone: z.string().regex(/^\+91[6-9]\d{9}$/), dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }), req.body);
    const { challengeId, code } = await service.requestOtp(body.phone, body.dateOfBirth);
    res.status(202).json({
      challengeId,
      message: 'If the details match a registered candidate, a code has been sent by SMS.',
      // DEMO_MODE only: show the code on screen instead of making the presenter open the SMS inbox.
      // Never enable in production: it defeats OTP and reveals which candidates exist.
      ...(o.demoMode && code ? { demoCode: code } : {}),
    });
  });
  app.get('/auth/demo-candidates', async (_req, res) => {
    if (!o.demoMode) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not available' } });
      return;
    }
    res.json(await service.demoCandidates());
  });
  app.post('/auth/candidate/verify', async (req, res) => {
    const body = parse(z.object({ challengeId: z.string().max(64), code: z.string().max(10) }), req.body);
    res.json(await service.verifyOtp(body.challengeId, body.code));
  });
  app.get('/me', auth, (req, res) => {
    res.json(principal(req));
  });
  app.get('/users', auth, requireRole('STATE'), async (_req, res) => {
    res.json(await service.listUsers());
  });

  const deadLetter = deadLetterWriter(database.db, CONSUMER);
  return {
    app,
    service,
    async start() {
      bus.consume({ durable: CONSUMER, stream: 'INTAKE', subjects: ['sp.intake.candidate.upserted'] }, async (e) => {
        await handleOnce(database.db, CONSUMER, e, (tx) => service.onCandidateUpserted(tx, e as EventEnvelope<never>));
      }, deadLetter);
      if (o.seed) await o.seed(service);
    },
  };
}
