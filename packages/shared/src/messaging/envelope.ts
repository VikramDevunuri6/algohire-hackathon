import { randomUUID } from 'node:crypto';
import { context, propagation } from '@opentelemetry/api';

export type EventKind = 'snapshot' | 'delta' | 'trigger';

export interface Actor {
  userId?: string;
  role?: string;
  onBehalfOf?: string | null;
  delegationId?: string | null;
  system?: string;
}

export interface EventEnvelope<P = unknown> {
  eventId: string;
  /** e.g. `certificate.revoked`. */
  type: string;
  /** NATS subject: `sp.<producer>.<type>`. */
  subject: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  kind: EventKind;
  /** Only certificate journal events carry a gapless global position. */
  position?: number;
  occurredAt: string;
  actor: Actor;
  traceparent?: string;
  payload: P;
}

export interface NewEvent<P> {
  type: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  kind: EventKind;
  position?: number;
  actor: Actor;
  payload: P;
  occurredAt?: Date;
}

/** Builds an envelope, capturing the current trace context so consumers can continue the trace. */
export function makeEvent<P>(producer: string, e: NewEvent<P>): EventEnvelope<P> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return {
    eventId: randomUUID(),
    type: e.type,
    subject: `sp.${producer}.${e.type}`,
    aggregateType: e.aggregateType,
    aggregateId: e.aggregateId,
    aggregateVersion: e.aggregateVersion,
    kind: e.kind,
    position: e.position,
    occurredAt: (e.occurredAt ?? new Date()).toISOString(),
    actor: e.actor,
    traceparent: carrier.traceparent,
    payload: e.payload,
  };
}
