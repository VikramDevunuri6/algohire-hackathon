import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeEvent, type Principal } from '@skillpass/shared';
import { buildWorkflow } from '../../src/app.js';
import { startTestService, tokenFor, type TestService } from '../../../../tests/support/service.js';
import { CENTRE_A, CENTRE_B, OFFICER_1, STATE } from '../../../../tests/support/fixtures.js';
import { waitFor } from '../../../../tests/support/infra.js';

const MIGRATIONS = join(import.meta.dirname, '../../drizzle');

/** Reads an SSE stream into an array of {event, data}. */
async function listen(url: string, token: string, signal: AbortSignal) {
  const events: { event: string; data: string }[] = [];
  const res = await fetch(`${url}/stream?access_token=${encodeURIComponent(token)}`, { signal });
  const status = res.status;
  if (status !== 200) return { status, events };
  void (async () => {
    const reader = res.body!.getReader();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += Buffer.from(value).toString();
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(chunk)?.[1];
          const data = /^data: (.*)$/m.exec(chunk)?.[1];
          if (ev && data) events.push({ event: ev, data });
        }
      }
    } catch {
      /* aborted */
    }
  })();
  return { status, events };
}

describe('SSE live updates (scope-filtered)', () => {
  let svc: TestService<object>;
  const ac = new AbortController();
  beforeAll(async () => {
    svc = await startTestService('workflow', MIGRATIONS, (ctx) => buildWorkflow(ctx, { sweepIntervalMs: 0 }));
  });
  afterAll(async () => {
    ac.abort();
    await svc.drop();
  });

  it('requires a valid token', async () => {
    const r = await fetch(`${svc.url}/stream?access_token=garbage`);
    expect(r.status).toBe(401);
  });

  it('sends a resync on connect, then only hints within the caller’s scope (no payload data)', async () => {
    const conns = new Map<string, Awaited<ReturnType<typeof listen>>>();
    for (const p of [STATE, CENTRE_A, CENTRE_B, OFFICER_1] as Principal[]) conns.set(p.sub, await listen(svc.url, await tokenFor(p), ac.signal));
    await waitFor(async () => [...conns.values()].every((c) => c.events.some((e) => e.event === 'resync')));
    await waitFor(async () => (svc.parts as unknown as { stream: { size: number } }).stream.size === 4);

    const batchId = randomUUID();
    const e = makeEvent('workflow', { type: 'revision.status_changed', aggregateType: 'batch', aggregateId: batchId, aggregateVersion: 2, kind: 'snapshot', actor: { system: 't' }, payload: { batchId, revisionNo: 1, centreId: 'centre-a', districtId: 'district-1', status: 'RETURNED', reason: 'secret reason text', version: 2 } });
    await svc.ctx.bus.publish(e);

    const hint = (sub: string) => conns.get(sub)!.events.find((x) => x.event === 'change' && x.data.includes(batchId));
    await waitFor(async () => hint(STATE.sub) && hint(CENTRE_A.sub) && hint(OFFICER_1.sub));
    expect(JSON.parse(hint(CENTRE_A.sub)!.data)).toEqual({ type: 'revision.status_changed', resource: 'batch', id: batchId, version: 2 });
    expect(hint(CENTRE_A.sub)!.data).not.toContain('secret reason');
    await new Promise((r) => setTimeout(r, 200));
    expect(hint(CENTRE_B.sub)).toBeUndefined(); // other centre: nothing
  });
});
