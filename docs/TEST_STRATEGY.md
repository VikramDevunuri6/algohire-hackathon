# Test Strategy

## Principles

1. **Real infrastructure for anything about correctness.** Locks, `SKIP LOCKED`, partial unique
   indexes, triggers, JetStream dedup and redelivery cannot be faked faithfully. Integration
   tests therefore run against the real PostgreSQL, NATS, Redis and S3 containers from
   `docker compose`. Nothing on a correctness path is mocked.
2. **Isolation without mocks.** Each test file gets a brand-new database with the service's real
   migrations (`tests/support/infra.ts:createTestDatabase`) and its own NATS namespace
   (`t_xxxx_*` streams and subjects), so files run in parallel without seeing each other.
3. **Deterministic failure injection.** `FaultInjector` lets a test arm a named point
   (`outbox:after-publish`, `worker:after-claim`, `worker:after-upload`, `worker:before-commit`)
   so the next pass through it throws, exactly as a crash there would. The e2e suite also kills
   real containers.
4. **Concurrency tests repeat.** Races are exercised with `Promise.all` over real connections, many
   rounds (20–30). The quorum test was **mutation-tested**: removing the `FOR UPDATE` makes it fail
   with "both committed, neither advanced", which proves it detects the race.
5. **Assert the invariant, not the mechanism.** For example "each phone received exactly one
   message", as reported by the provider stand-in itself, rather than "the dispatcher called send
   once".

## Layers

| Layer | Command | What | Count (2026-11-28) |
|---|---|---|---|
| Unit | `pnpm test:unit` | rule evaluation, CSV validation, phone normalization | 13 |
| Integration | `pnpm test:integration` (needs `pnpm infra:up`) | each service in-process over HTTP against real infrastructure; cross-service consistency (certificate + verification together) | 70 |
| End-to-end | `pnpm test:e2e` (needs the full stack: `docker compose up -d`) | through the gateway, against the containers; stops, kills and restarts services | 10 |

## Failure scenarios covered

| Scenario | How it is simulated |
|---|---|
| Crash after publish, before marking the outbox row | FaultInjector `outbox:after-publish` |
| Crash after commit, before ack | handler throws after its transaction commits |
| Poison message | handler always throws, `max_deliver` 2 → dead letter |
| Worker dies mid-batch | FaultInjector at three points + `docker compose kill certificate` during 75 issuances |
| Stalled worker past its lease | lease 200 ms, sleep, another worker reclaims → fencing rejects the stale commit |
| Certificate service partitioned from verification | switchable journal source; freshness budget 2 s |
| Broker down | `docker compose stop nats` during approvals; projector poll-only path |
| Approvals service down | `docker compose stop workflow` while verifying |
| Redis down / restarted | limiter pointed at a dead port (two replicas); `docker compose stop redis` |
| WhatsApp/SMS misbehaving | stand-in chaos: refusals, hanging responses after accepting, delivery failures, TTL expiry, duplicate, dropped and out-of-order receipts, both offline |
| Partner portal offline | stand-in portal offline, then back; retry window expiry → DEAD → manual redelivery |
| Data loss | projection rows and checkpoint wiped; full replay |

## Known gaps

* The UI has no automated tests (it is deliberately thin; all rules are enforced server side).
* The OTP flow is checked manually (SETUP.md) and through code review, not by an automated test.
* No load test is committed. The DEPLOYMENT.md capacity figures are estimates.
* The "10 minutes" / "1 hour" durations in M-6 and M-7 are compressed to seconds in tests. The
  mechanisms (outbox retention, 72 h webhook retries) do not depend on duration.
