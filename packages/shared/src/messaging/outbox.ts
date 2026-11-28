import type { Database, DbOrTx } from '../db.js';
import { FaultInjector, InjectedFault, noFaults } from '../faults.js';
import type { Logger } from '../logger.js';
import type { EventEnvelope } from './envelope.js';
import { outbox } from './tables.js';
import type { Bus } from './bus.js';

/** Stage events in the caller's transaction. They are published only if that transaction commits. */
export async function enqueue(tx: DbOrTx, ...events: EventEnvelope[]): Promise<void> {
  if (events.length === 0) return;
  await tx.insert(outbox).values(
    events.map((e) => ({ eventId: e.eventId, subject: e.subject, envelope: e })),
  );
}

export interface RelayOptions {
  database: Database;
  bus: Bus;
  log: Logger;
  faults?: FaultInjector;
  batchSize?: number;
  intervalMs?: number;
}

/**
 * Publishes committed outbox rows to JetStream.
 *
 * Rows are claimed with FOR UPDATE SKIP LOCKED so any number of replicas can run a relay.
 * Each message is published with `Nats-Msg-Id = eventId`; if we crash after publishing but before
 * marking the row, the republish is dropped by JetStream's duplicate window (and by consumer
 * inboxes beyond it). Delivery is therefore at-least-once into the stream, effectively-once
 * into consumers.
 */
export class OutboxRelay {
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;
  private wake?: () => void;

  constructor(private readonly o: RelayOptions) {}

  start(): void {
    this.stopped = false;
    void this.loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    while (this.running) await new Promise((r) => setTimeout(r, 10));
  }

  /** Ask the relay to run now instead of waiting for the next poll. */
  kick(): void {
    this.wake?.();
  }

  private async loop() {
    while (!this.stopped) {
      this.running = true;
      let published = 0;
      try {
        published = await this.publishBatch();
      } catch (err) {
        this.o.log.warn({ err: String(err) }, 'outbox relay batch failed');
      }
      this.running = false;
      if (this.stopped) break;
      if (published === 0) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
          this.timer = setTimeout(resolve, this.o.intervalMs ?? 250);
        });
        clearTimeout(this.timer);
      }
    }
  }

  /** Publishes one batch; returns the number of rows marked published. Exposed for tests. */
  async publishBatch(): Promise<number> {
    const { database, bus, log } = this.o;
    const faults = this.o.faults ?? noFaults;
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ seq: number; event_id: string; subject: string; envelope: EventEnvelope }>(
        `SELECT seq, event_id, subject, envelope FROM outbox
          WHERE published_at IS NULL ORDER BY seq LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [this.o.batchSize ?? 100],
      );
      const done: number[] = [];
      let failure: string | undefined;
      for (const row of rows) {
        try {
          await bus.publish(row.envelope, row.event_id);
          await faults.hit('outbox:after-publish');
          done.push(row.seq);
        } catch (err) {
          if (err instanceof InjectedFault) throw err; // simulate dying before the UPDATE
          failure = String(err);
          break; // keep order: stop at the first failure, retry later
        }
      }
      if (done.length) await client.query('UPDATE outbox SET published_at = now() WHERE seq = ANY($1)', [done]);
      if (failure && rows.length > done.length) {
        await client.query('UPDATE outbox SET attempts = attempts + 1, last_error = $2 WHERE seq = $1', [
          rows[done.length]!.seq,
          failure.slice(0, 500),
        ]);
        log.warn({ failure }, 'outbox publish failed; will retry');
      }
      await client.query('COMMIT');
      return done.length;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
