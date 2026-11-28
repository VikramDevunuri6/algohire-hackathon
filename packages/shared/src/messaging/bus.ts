import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  AckPolicy,
  connect,
  DeliverPolicy,
  headers,
  type JetStreamClient,
  type JsMsg,
  type NatsConnection,
  nanos,
  RetentionPolicy,
  StorageType,
} from 'nats';
import type { Logger } from '../logger.js';
import type { EventEnvelope } from './envelope.js';

/** One stream per producing service. JetStream is the transport; Postgres is the record. */
export const STREAMS = {
  IDENTITY: 'sp.identity.>',
  INTAKE: 'sp.intake.>',
  WORKFLOW: 'sp.workflow.>',
  CERT: 'sp.cert.>',
  NOTIFY: 'sp.notify.>',
  VERIFY: 'sp.verify.>',
  PARTNER: 'sp.partner.>',
} as const;
export type StreamName = keyof typeof STREAMS;

export const STREAM_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;
export const DEFAULT_MAX_DELIVER = 10;

export interface ConsumerSpec {
  /** Durable consumer name, shared by all replicas of a service (work distribution). */
  durable: string;
  stream: StreamName;
  /** Subjects relative to the namespace, e.g. `sp.cert.journal.>`. */
  subjects: string[];
  maxDeliver?: number;
  ackWaitMs?: number;
}

export interface Delivery {
  deliveryCount: number;
  subject: string;
}

export type Handler = (event: EventEnvelope, delivery: Delivery) => Promise<void>;

/**
 * Thin wrapper around a NATS connection. `ns` namespaces stream and subject names so that tests
 * can run against one shared NATS server without seeing each other's messages.
 */
export class Bus {
  readonly js: JetStreamClient;
  private stopping = false;
  private loops: Promise<void>[] = [];

  constructor(
    readonly nc: NatsConnection,
    readonly log: Logger,
    readonly ns = '',
  ) {
    this.js = nc.jetstream();
  }

  static async connect(url: string, name: string, log: Logger, ns = ''): Promise<Bus> {
    const nc = await connect({
      servers: url,
      name,
      maxReconnectAttempts: -1,
      reconnectTimeWait: 1_000,
      waitOnFirstConnect: true,
      pingInterval: 10_000,
    });
    (async () => {
      for await (const s of nc.status()) log.info({ natsStatus: s.type }, 'nats status');
    })().catch(() => undefined);
    return new Bus(nc, log, ns);
  }

  subject(s: string): string {
    return this.ns ? `${this.ns}.${s}` : s;
  }

  streamName(name: StreamName): string {
    return this.ns ? `${this.ns}_${name}` : name;
  }

  async ensureStreams(): Promise<void> {
    const jsm = await this.nc.jetstreamManager();
    for (const [name, subject] of Object.entries(STREAMS)) {
      const cfg = {
        name: this.streamName(name as StreamName),
        subjects: [this.subject(subject)],
        retention: RetentionPolicy.Limits,
        storage: StorageType.File,
        max_age: nanos(STREAM_MAX_AGE_MS),
        duplicate_window: nanos(DUPLICATE_WINDOW_MS),
        num_replicas: 1,
      };
      try {
        await jsm.streams.info(cfg.name);
      } catch {
        try {
          await jsm.streams.add(cfg);
        } catch (err) {
          if (!/already in use|exists/i.test(String(err))) throw err;
        }
      }
    }
  }

  async ensureConsumer(spec: ConsumerSpec): Promise<void> {
    const jsm = await this.nc.jetstreamManager();
    const cfg = {
      durable_name: spec.durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      ack_wait: nanos(spec.ackWaitMs ?? 30_000),
      max_deliver: spec.maxDeliver ?? DEFAULT_MAX_DELIVER,
      filter_subjects: spec.subjects.map((s) => this.subject(s)),
      max_ack_pending: 1_000,
    };
    const stream = this.streamName(spec.stream);
    try {
      await jsm.consumers.info(stream, spec.durable);
      await jsm.consumers.update(stream, spec.durable, cfg);
    } catch {
      await jsm.consumers.add(stream, cfg);
    }
  }

  /** Publishes an envelope directly (used by the outbox relay). */
  async publish(env: EventEnvelope, msgId = env.eventId): Promise<void> {
    const h = headers();
    if (env.traceparent) h.set('traceparent', env.traceparent);
    await this.js.publish(this.subject(env.subject), JSON.stringify(env), { msgID: msgId, headers: h, timeout: 5_000 });
  }

  /**
   * Runs a durable pull consumer until `stop()`. The handler must be idempotent (use the inbox).
   *  - success → ack (after the handler's transaction committed)
   *  - failure → nak with exponential backoff
   *  - failure on the last allowed delivery → `onDeadLetter`, then `term` so the stream moves on
   */
  consume(spec: ConsumerSpec, handler: Handler, onDeadLetter?: (event: EventEnvelope | undefined, subject: string, error: string) => Promise<void>): void {
    const maxDeliver = spec.maxDeliver ?? DEFAULT_MAX_DELIVER;
    const tracer = trace.getTracer('skillpass-bus');
    const loop = async () => {
      while (!this.stopping) {
        try {
          await this.ensureConsumer(spec);
          const consumer = await this.js.consumers.get(this.streamName(spec.stream), spec.durable);
          const messages = await consumer.consume({ max_messages: 50, expires: 5_000 });
          for await (const m of messages) {
            if (this.stopping) {
              m.nak();
              break;
            }
            await this.handleMessage(m, handler, maxDeliver, tracer, onDeadLetter);
          }
        } catch (err) {
          if (this.stopping) break;
          this.log.warn({ err: String(err), durable: spec.durable }, 'consumer loop error; restarting');
          await new Promise((r) => setTimeout(r, 1_000));
        }
      }
    };
    this.loops.push(loop());
  }

  private async handleMessage(
    m: JsMsg,
    handler: Handler,
    maxDeliver: number,
    tracer: ReturnType<typeof trace.getTracer>,
    onDeadLetter?: (event: EventEnvelope | undefined, subject: string, error: string) => Promise<void>,
  ) {
    let env: EventEnvelope | undefined;
    try {
      env = JSON.parse(m.string()) as EventEnvelope;
    } catch {
      await onDeadLetter?.(undefined, m.subject, 'unparseable message');
      m.term();
      return;
    }
    const parent = propagation.extract(ROOT_CONTEXT, { traceparent: env.traceparent ?? m.headers?.get('traceparent') ?? '' });
    await context.with(parent, () =>
      tracer.startActiveSpan(`consume ${env!.type}`, { kind: SpanKind.CONSUMER, attributes: { 'event.id': env!.eventId } }, async (span) => {
        const deliveryCount = m.info.deliveryCount;
        try {
          await handler(env!, { deliveryCount, subject: m.subject });
          m.ack();
        } catch (err) {
          span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
          if (deliveryCount >= maxDeliver) {
            this.log.error({ err: String(err), eventId: env!.eventId, subject: m.subject }, 'dead-lettering message');
            try {
              await onDeadLetter?.(env, m.subject, String(err));
              m.term();
            } catch {
              m.nak(30_000);
            }
          } else {
            const delay = Math.min(60_000, 500 * 2 ** deliveryCount);
            this.log.warn({ err: String(err), eventId: env!.eventId, deliveryCount, delay }, 'handler failed; nak');
            m.nak(delay);
          }
        } finally {
          span.end();
        }
      }),
    );
  }

  async close(): Promise<void> {
    this.stopping = true;
    try {
      await this.nc.drain();
    } catch {
      await this.nc.close().catch(() => undefined);
    }
    await Promise.allSettled(this.loops);
  }
}
