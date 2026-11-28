import type { Request, Response } from 'express';
import type { Subscription } from 'nats';
import { decodeJwt } from 'jose';
import { type Bus, type EventEnvelope, type Logger, type Principal, principal } from '@skillpass/shared';

/** What a browser receives: a hint that something changed, never the data itself. */
export interface Hint {
  type: string;
  resource: string;
  id: string;
  version: number;
}

interface Client {
  p: Principal;
  res: Response;
}

/**
 * Who may be told that an event happened. The hint carries no payload, but even the fact that
 * a batch or certificate changed is scoped: a centre only hears about its own batches, an officer
 * about their district, a candidate about their own certificates.
 */
export function visibleTo(p: Principal, e: EventEnvelope<Record<string, unknown>>): boolean {
  if (p.role === 'STATE') return true;
  const pl = e.payload ?? {};
  switch (p.role) {
    case 'QUALITY':
      return e.subject.includes('.workflow.');
    case 'CENTRE':
      return typeof pl.centreId === 'string' && pl.centreId === p.centreId;
    case 'DISTRICT_OFFICER':
      return typeof pl.districtId === 'string' && pl.districtId === p.districtId;
    case 'CANDIDATE':
      return typeof pl.candidateId === 'string' && pl.candidateId === p.candidateId;
    default:
      return false;
  }
}

export function toHint(e: EventEnvelope<Record<string, unknown>>): Hint {
  const pl = e.payload ?? {};
  const id = (pl.batchId ?? pl.certificateId ?? pl.stageId ?? e.aggregateId) as string;
  return { type: e.type, resource: e.aggregateType, id, version: e.aggregateVersion };
}

/**
 * One NATS subscription per process fans out to all connected browsers. Delivery is best effort
 * by design: the client re-fetches authoritative state on (re)connect and on every hint, so a
 * missed hint only delays a screen refresh until the next one.
 */
export class EventStream {
  private readonly clients = new Set<Client>();
  private sub?: Subscription;
  private heartbeat?: NodeJS.Timeout;

  constructor(
    private readonly bus: Bus,
    private readonly log: Logger,
  ) {}

  start() {
    this.sub = this.bus.nc.subscribe(this.bus.subject('sp.>'));
    void (async () => {
      for await (const m of this.sub!) {
        let e: EventEnvelope<Record<string, unknown>>;
        try {
          e = JSON.parse(m.string());
        } catch {
          continue;
        }
        if (e.subject?.startsWith('sp.intake.candidate.') || e.subject?.startsWith('sp.partner.key.')) continue; // never relevant to screens
        const hint = toHint(e);
        for (const c of this.clients) if (visibleTo(c.p, e)) c.res.write(`event: change\ndata: ${JSON.stringify(hint)}\n\n`);
      }
    })();
    this.heartbeat = setInterval(() => {
      for (const c of this.clients) c.res.write(': heartbeat\n\n');
    }, 15_000);
  }

  handler = (req: Request, res: Response) => {
    const p = principal(req);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 3000\n');
    // Tell the client to (re)load everything: covers anything missed while disconnected.
    res.write(`event: resync\ndata: {}\n\n`);
    const client: Client = { p, res };
    this.clients.add(client);
    // The stream must not outlive the token that authorized it.
    const token = String(req.query.access_token ?? req.headers.authorization?.slice(7) ?? '');
    let expiry: NodeJS.Timeout | undefined;
    try {
      const exp = decodeJwt(token).exp;
      if (exp) expiry = setTimeout(() => res.end(), Math.max(0, exp * 1000 - Date.now()));
    } catch {
      /* already verified by authenticate() */
    }
    req.on('close', () => {
      clearTimeout(expiry);
      this.clients.delete(client);
    });
  };

  stop() {
    clearInterval(this.heartbeat);
    this.sub?.unsubscribe();
    for (const c of this.clients) c.res.end();
    this.clients.clear();
  }

  get size() {
    return this.clients.size;
  }
}
