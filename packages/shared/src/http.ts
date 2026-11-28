import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { ZodError, type ZodType } from 'zod';
import { AppError, badRequest } from './errors.js';
import type { Logger } from './logger.js';

export interface HealthCheck {
  name: string;
  check: () => Promise<boolean>;
  /** Critical checks make /ready fail; non-critical ones are reported but do not. */
  critical?: boolean;
}

export function createHttpApp(log: Logger, opts: { jsonLimit?: string } = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: opts.jsonLimit ?? '256kb' }));
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      if (req.path === '/health' || req.path === '/ready') return;
      log.info({ method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - start }, 'http');
    });
    next();
  });
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
  return app;
}

export function mountReadiness(app: Express, checks: HealthCheck[]): void {
  app.get('/ready', async (_req, res) => {
    const results: Record<string, boolean> = {};
    await Promise.all(
      checks.map(async (c) => {
        results[c.name] = await Promise.race([
          c.check().catch(() => false),
          new Promise<boolean>((r) => setTimeout(() => r(false), 2_000)),
        ]);
      }),
    );
    const ready = checks.every((c) => c.critical === false || results[c.name]);
    res.status(ready ? 200 : 503).json({ ready, checks: results });
  });
}

/** Final error handler: AppError → its status, validation → 400, everything else → 500 without internals. */
export function errorHandler(log: Logger) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: 'Invalid request', details: err.issues } });
      return;
    }
    if (err instanceof AppError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    const e = err as { type?: string; status?: number };
    if (e?.type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' } });
      return;
    }
    if (e?.type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'MALFORMED_JSON', message: 'Malformed JSON body' } });
      return;
    }
    log.error({ err: err instanceof Error ? { message: err.message, stack: err.stack } : String(err), path: req.path }, 'unhandled error');
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal error' } });
  };
}

export function parse<T>(schema: ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data);
  if (!r.success) throw badRequest('VALIDATION_FAILED', 'Invalid request', r.error.issues);
  return r.data;
}
