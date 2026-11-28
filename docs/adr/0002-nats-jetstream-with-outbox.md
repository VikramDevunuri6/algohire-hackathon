# ADR-0002: NATS JetStream as transport, Postgres outbox/journal as the record

**Status:** accepted

**Context.** We need durable, replayable, at-least-once messaging that is easy to run locally,
plus "nothing lost or acted on twice across restarts".

**Decision.** NATS JetStream: one stream per producing service (limits retention, 7 days, file
storage, 2-minute dedup window), durable pull consumers with explicit acks and bounded redelivery.
Every producer writes events to a Postgres **outbox** in the same transaction as its state change;
every consumer dedups in a Postgres **inbox** in the same transaction as its effect. The
certificate journal in Postgres, not the stream, is the source for rebuilding verification.

**Why not Kafka/Redpanda?** Per-partition ordering and long retention are attractive, but our one
strongly ordered stream (the certificate lifecycle) gets total order from the gapless Postgres
journal anyway. Kafka would add operational weight (partitions, consumer group rebalancing) for no
correctness gain. **Why not RabbitMQ?** Weaker replay story; JetStream gives replay, dedup and
redelivery backoff in one small binary.

**Consequences.** The broker can be down without losing anything (the outbox buffers) and without
stopping verification (the projector polls the journal). Cost: every producer runs a relay, and
consumers must be idempotent (enforced by the shared `handleOnce`).
