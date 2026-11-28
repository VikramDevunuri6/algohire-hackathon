import { randomUUID } from 'node:crypto';
import express, { type Express } from 'express';

/**
 * Stand-ins for the outside world: a WhatsApp BSP, an SMS gateway, and partner portals that
 * receive webhooks. They implement the provider contract the notification service relies on
 * (docs/ARCHITECTURE.md §9.1) and misbehave on demand:
 *
 *   offline                  every request → 503
 *   failRate                 send rejected with 500 (not accepted)
 *   timeoutRate              send ACCEPTED but the HTTP response hangs (client sees a timeout:
 *                            the ambiguous case)
 *   deliveryFailRate         accepted, later FAILED
 *   deliveryDelayMs [min,max] time from accept to final outcome (beyond the TTL → EXPIRED)
 *   duplicateCallbackRate    callbacks sent twice
 *   reorderCallbacks         SENT callback delivered after the final one
 *   dropCallbackRate         final callback never sent (only status() reveals it)
 */
export type Channel = 'whatsapp' | 'sms';
export type MsgStatus = 'ACCEPTED' | 'SENT' | 'DELIVERED' | 'FAILED' | 'EXPIRED';

export interface Chaos {
  offline: boolean;
  failRate: number;
  timeoutRate: number;
  hangMs: number;
  deliveryFailRate: number;
  deliveryDelayMs: [number, number];
  duplicateCallbackRate: number;
  reorderCallbacks: boolean;
  dropCallbackRate: number;
}

const defaultChaos = (): Chaos => ({
  offline: false,
  failRate: 0,
  timeoutRate: 0,
  hangMs: 8_000,
  deliveryFailRate: 0,
  deliveryDelayMs: [50, 300],
  duplicateCallbackRate: 0,
  reorderCallbacks: false,
  dropCallbackRate: 0,
});

interface Message {
  providerMessageId: string;
  clientRef: string;
  channel: Channel;
  to: string;
  body: string;
  ttlSeconds: number;
  callbackUrl?: string;
  status: MsgStatus;
  acceptedAt: number;
  finalAt?: number;
}

interface HookDelivery {
  receivedAt: string;
  headers: Record<string, string>;
  body: string;
}

export function createProviders(opts: { random?: () => number } = {}): Express & { reset(): void } {
  const random = opts.random ?? Math.random;
  const chaos: Record<Channel, Chaos> = { whatsapp: defaultChaos(), sms: defaultChaos() };
  const messages = new Map<string, Message>(); // key: channel:clientRef
  const partnerOffline = new Set<string>();
  const hooks = new Map<string, HookDelivery[]>();
  const sentCallbacks: { channel: Channel; clientRef: string; status: MsgStatus }[] = [];

  const app = express() as Express & { reset(): void };
  app.reset = () => {
    chaos.whatsapp = defaultChaos();
    chaos.sms = defaultChaos();
    messages.clear();
    partnerOffline.clear();
    hooks.clear();
    sentCallbacks.length = 0;
  };
  app.disable('x-powered-by');
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  const pick = ([a, b]: [number, number]) => a + Math.floor(random() * Math.max(1, b - a));

  async function callback(m: Message, status: MsgStatus) {
    if (!m.callbackUrl) return;
    const body = JSON.stringify({ channel: m.channel, providerMessageId: m.providerMessageId, clientRef: m.clientRef, status, occurredAt: new Date().toISOString() });
    const send = () =>
      fetch(m.callbackUrl!, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(3_000) })
        .then(() => sentCallbacks.push({ channel: m.channel, clientRef: m.clientRef, status }))
        .catch(() => undefined);
    await send();
    if (random() < chaos[m.channel].duplicateCallbackRate) setTimeout(() => void send(), 50);
  }

  /** Decides the message's fate when it is accepted; honours the TTL guarantee of the contract. */
  function schedule(m: Message) {
    const c = chaos[m.channel];
    const delay = pick(c.deliveryDelayMs);
    const willFail = random() < c.deliveryFailRate;
    const dropFinal = random() < c.dropCallbackRate;
    const ttlMs = m.ttlSeconds * 1000;
    const finalStatus: MsgStatus = delay > ttlMs ? 'EXPIRED' : willFail ? 'FAILED' : 'DELIVERED';
    const at = Math.min(delay, ttlMs);
    setTimeout(() => {
      m.status = 'SENT';
      if (!c.reorderCallbacks) void callback(m, 'SENT');
    }, Math.floor(at / 2));
    setTimeout(() => {
      m.status = finalStatus; // never DELIVERED after the TTL: EXPIRED is final
      m.finalAt = Date.now();
      if (!dropFinal) void callback(m, finalStatus);
      if (c.reorderCallbacks) setTimeout(() => void callback(m, 'SENT'), 30); // stale, out of order
    }, at);
  }

  for (const channel of ['whatsapp', 'sms'] as const) {
    app.post(`/${channel}/messages`, express.json({ limit: '32kb' }), async (req, res) => {
      const c = chaos[channel];
      if (c.offline) {
        res.status(503).json({ error: 'provider offline' });
        return;
      }
      const { clientRef, to, body, ttlSeconds, callbackUrl } = req.body ?? {};
      if (typeof clientRef !== 'string' || typeof to !== 'string' || typeof body !== 'string') {
        res.status(400).json({ error: 'clientRef, to and body are required' });
        return;
      }
      const key = `${channel}:${clientRef}`;
      const existing = messages.get(key);
      if (existing) {
        // Contract: idempotent by clientRef.
        res.status(200).json({ providerMessageId: existing.providerMessageId, status: existing.status, duplicate: true });
        return;
      }
      if (random() < c.failRate) {
        res.status(500).json({ error: 'internal provider error' });
        return;
      }
      const m: Message = { providerMessageId: randomUUID(), clientRef, channel, to, body, ttlSeconds: Number(ttlSeconds) || 600, callbackUrl, status: 'ACCEPTED', acceptedAt: Date.now() };
      messages.set(key, m);
      schedule(m);
      if (random() < c.timeoutRate) await new Promise((r) => setTimeout(r, c.hangMs)); // accepted, but the caller times out
      if (!res.headersSent && !res.writableEnded) res.status(202).json({ providerMessageId: m.providerMessageId, status: m.status });
    });

    app.get(`/${channel}/messages/:clientRef`, (req, res) => {
      if (chaos[channel].offline) {
        res.status(503).json({ error: 'provider offline' });
        return;
      }
      const m = messages.get(`${channel}:${req.params.clientRef}`);
      if (!m) {
        res.status(404).json({ status: 'NOT_FOUND' });
        return;
      }
      res.json({ providerMessageId: m.providerMessageId, status: m.status });
    });
  }

  // ---- chaos control and inspection (test/demo only)
  app.get('/_chaos', (_req, res) => {
    res.json(chaos);
  });
  app.post('/_chaos/:channel', express.json(), (req, res) => {
    const ch = req.params.channel as Channel;
    if (ch !== 'whatsapp' && ch !== 'sms') {
      res.status(404).end();
      return;
    }
    chaos[ch] = { ...chaos[ch], ...(req.body as Partial<Chaos>) };
    res.json(chaos[ch]);
  });
  app.post('/_reset', (_req, res) => {
    app.reset();
    res.json({ ok: true });
  });
  /** What arrived on a phone (delivered messages only): the demo's "candidate phone". */
  app.get('/_inbox', (req, res) => {
    const to = String(req.query.to ?? '');
    res.json(
      [...messages.values()]
        .filter((m) => m.to === to && m.status === 'DELIVERED')
        .sort((a, b) => (a.finalAt ?? 0) - (b.finalAt ?? 0))
        .map((m) => ({ channel: m.channel, body: m.body, clientRef: m.clientRef, deliveredAt: new Date(m.finalAt!).toISOString() })),
    );
  });
  app.get('/_messages', (_req, res) => {
    res.json({ messages: [...messages.values()].map(({ body: _b, ...m }) => m), callbacks: sentCallbacks });
  });

  // ---- partner portal webhook receivers
  app.post('/partner-portal/:portalId/webhooks', express.raw({ type: '*/*', limit: '64kb' }), (req, res) => {
    const id = req.params.portalId;
    if (partnerOffline.has(id)) {
      res.status(503).json({ error: 'portal offline' });
      return;
    }
    const list = hooks.get(id) ?? [];
    list.push({
      receivedAt: new Date().toISOString(),
      headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])),
      body: Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '',
    });
    hooks.set(id, list);
    res.status(200).json({ received: true });
  });
  app.get('/partner-portal/:portalId/webhooks', (req, res) => {
    res.json(hooks.get(req.params.portalId) ?? []);
  });
  app.post('/_chaos/partner/:portalId', express.json(), (req, res) => {
    if (req.body?.offline) partnerOffline.add(req.params.portalId);
    else partnerOffline.delete(req.params.portalId);
    res.json({ portalId: req.params.portalId, offline: partnerOffline.has(req.params.portalId) });
  });

  return app;
}
