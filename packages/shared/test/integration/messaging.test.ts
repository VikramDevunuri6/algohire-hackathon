import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { join } from 'node:path';
import {
  type Bus,
  deadLetterWriter,
  FaultInjector,
  InjectedFault,
  OutboxRelay,
  enqueue,
  handleOnce,
  makeEvent,
} from '../../src/index.js';
import { createTestBus, createTestDatabase, deleteNamespace, testLog, uniq, waitFor, sleep } from '../../../../tests/support/infra.js';

const MIGRATIONS = join(import.meta.dirname, '../fixtures/drizzle');

describe('outbox → JetStream → inbox (real Postgres + NATS)', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let bus: Bus;

  beforeAll(async () => {
    database = await createTestDatabase('shared', MIGRATIONS);
    await database.db.execute(sql`CREATE TABLE effects (event_id uuid NOT NULL, consumer text NOT NULL)`);
    bus = await createTestBus();
  });

  afterAll(async () => {
    await deleteNamespace(bus);
    await bus.close();
    await database.drop();
  });

  const effectCount = async (eventId: string) =>
    Number((await database.db.execute(sql`SELECT count(*)::int AS n FROM effects WHERE event_id = ${eventId}`)).rows[0]!.n);

  function testEvent() {
    return makeEvent('intake', { type: `test.${uniq('e')}`, aggregateType: 't', aggregateId: 'a', aggregateVersion: 1, kind: 'trigger', actor: { system: 'test' }, payload: {} });
  }

  it('T-2: crash after publish but before marking the row → republished, but consumed exactly once', async () => {
    const faults = new FaultInjector();
    const relay = new OutboxRelay({ database, bus, log: testLog, faults });
    const ev = testEvent();
    await database.db.transaction((tx) => enqueue(tx, ev));

    faults.arm('outbox:after-publish');
    await expect(relay.publishBatch()).rejects.toBeInstanceOf(InjectedFault);
    // The row is still unpublished: the "crash" rolled back the mark.
    const pending = await database.db.execute(sql`SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL`);
    expect(pending.rows[0]!.n).toBe(1);

    expect(await relay.publishBatch()).toBe(1); // republish with the same Nats-Msg-Id

    const jsm = await bus.nc.jetstreamManager();
    const info = await jsm.streams.info(bus.streamName('INTAKE'));
    // JetStream's duplicate window dropped the second copy.
    const count = await countSubject(ev.subject);
    expect(count).toBe(1);
    expect(info.state.messages).toBeGreaterThanOrEqual(1);
  });

  it('beyond the dedup window, the consumer inbox still guarantees one effect', async () => {
    const ev = testEvent();
    const consumer = uniq('c');
    // Publish the same event twice with different Nats-Msg-Ids (simulates a republish after the 2-minute window).
    await bus.publish(ev, `${ev.eventId}-1`);
    await bus.publish(ev, `${ev.eventId}-2`);
    bus.consume({ durable: consumer, stream: 'INTAKE', subjects: [ev.subject] }, async (e) => {
      await handleOnce(database.db, consumer, e, async (tx) => {
        await tx.execute(sql`INSERT INTO effects (event_id, consumer) VALUES (${e.eventId}, ${consumer})`);
      });
    });
    await waitFor(async () => (await consumerPending(consumer)) === 0 && (await effectCount(ev.eventId)) >= 1);
    await sleep(300);
    expect(await effectCount(ev.eventId)).toBe(1);
  });

  it('T-3: consumer crashes after commit but before ack → redelivered, not re-applied', async () => {
    const ev = testEvent();
    const consumer = uniq('c');
    await bus.publish(ev);
    let deliveries = 0;
    bus.consume({ durable: consumer, stream: 'INTAKE', subjects: [ev.subject] }, async (e) => {
      deliveries++;
      await handleOnce(database.db, consumer, e, async (tx) => {
        await tx.execute(sql`INSERT INTO effects (event_id, consumer) VALUES (${e.eventId}, ${consumer})`);
      });
      // The transaction committed; now "crash" before the ack is sent.
      if (deliveries === 1) throw new InjectedFault('consumer:after-commit');
    });
    await waitFor(async () => deliveries >= 2 && (await consumerPending(consumer)) === 0, { timeout: 20_000 });
    expect(await effectCount(ev.eventId)).toBe(1);
  });

  it('poison message is dead-lettered after max_deliver and does not block the stream', async () => {
    const consumer = uniq('c');
    const poison = testEvent();
    const subjectBase = poison.subject;
    await bus.publish(poison);
    bus.consume(
      { durable: consumer, stream: 'INTAKE', subjects: [subjectBase], maxDeliver: 2 },
      async () => {
        throw new Error('always fails');
      },
      deadLetterWriter(database.db, consumer),
    );
    const row = await waitFor(async () => {
      const r = await database.db.execute(sql`SELECT * FROM dead_letters WHERE consumer = ${consumer}`);
      return r.rows[0];
    }, { timeout: 20_000 });
    expect(row.event_id).toBe(poison.eventId);
  });

  async function countSubject(subject: string): Promise<number> {
    const jsm = await bus.nc.jetstreamManager();
    const info = await jsm.streams.info(bus.streamName('INTAKE'), { subjects_filter: bus.subject(subject) });
    return info.state.subjects?.[bus.subject(subject)] ?? 0;
  }

  async function consumerPending(durable: string): Promise<number> {
    const jsm = await bus.nc.jetstreamManager();
    const ci = await jsm.consumers.info(bus.streamName('INTAKE'), durable);
    return ci.num_pending + ci.num_ack_pending;
  }
});
