# SkillPass Architecture

This document is the design of record. Every mechanism described here is either implemented
(see `docs/REQUIREMENTS_TRACEABILITY.md` for the test that proves it) or explicitly marked
**(planned)** / **(not implemented)**.

## 1. Shape of the system

```mermaid
flowchart LR
  subgraph Clients
    WEB[React web app<br/>centre / officer / state / candidate]
    PUB[Public verifier<br/>browser / QR scan]
    PORTAL[Partner portals<br/>API key]
  end
  GW[gateway<br/>nginx: routing, body limits,<br/>static web app]
  WEB --> GW
  PUB --> GW
  PORTAL --> GW

  GW --> ID[identity]
  GW --> IN[intake]
  GW --> WF[workflow]
  GW --> CE[certificate]
  GW --> NO[notification]
  GW --> VE[verification]
  GW --> PA[partner]

  subgraph Infra
    NATS[(NATS JetStream)]
    PG[(PostgreSQL<br/>one database per service)]
    RD[(Redis)]
    S3[(MinIO<br/>private bucket)]
  end

  IN -- outbox --> NATS
  WF -- outbox --> NATS
  CE -- outbox --> NATS
  NO -- outbox --> NATS
  VE -- outbox --> NATS
  PA -- outbox --> NATS
  ID -- outbox --> NATS

  VE -. "journal catch-up + freshness<br/>(HTTP, read-only)" .-> CE
  CE --> S3
  NO --> WA[fake WhatsApp]
  NO --> SMS[fake SMS]
  PA --> HOOK[fake partner webhook receiver]
  ID --> SMS
```

Seven business services, one gateway, four pieces of infrastructure, three provider stand-ins.

| Service | Owns (its own database) | Why it is its own service |
|---|---|---|
| **identity** | staff users, roles and scopes, candidate login principals, OTP challenges, signing keys | Issues RS256 JWTs. Every other service verifies tokens locally with the public key, so identity being down stops new logins but nothing else. |
| **intake** | courses, immutable rule versions, batches, immutable batch revisions, candidate registry (stable identity), eligibility evaluations | The centre-facing write path. Rule evaluation is pure and versioned. Spreadsheet parsing is untrusted-input heavy and is isolated here. |
| **workflow** | approval stage instances, votes, overrides, delegations, SLA deadlines, escalations; hosts the SSE endpoint | The concurrency hotspot (quorum). It must be able to go down (moment 6) without affecting issuance or verification. |
| **certificate** | certificate registry, gapless lifecycle **journal**, issuance jobs, correction requests, PDF objects | The single authority on "is this certificate active". All uniqueness invariants live in one database so they can be enforced by constraints. |
| **notification** | per-certificate cross-channel delivery state machine, attempts, provider receipts | Slow and unreliable external work, isolated so a provider outage only grows this service's backlog. |
| **verification** | read-only projection of the journal, projection checkpoint and freshness, partner key replica, check log outbox | The hot read path. Depends at runtime only on its own database (plus Redis as an optional accelerator) and on the certificate journal for *freshness*. |
| **partner** | partners, hashed API keys, webhook endpoints and secrets, subscriptions (who saw which certificate version), webhook delivery jobs | Webhook retries that run for days, and the partner-facing configuration, must never compete with verification for resources. |

### Boundaries I chose not to draw

* **No separate realtime service.** SSE is a small module mounted in `workflow`, which is where
  most live UI state comes from (batch and queue state). It subscribes to NATS subjects and pushes
  *invalidation hints*, not state (see §11). If workflow is down, the web app falls back to polling.
  A separate service would add a deployable unit with no data of its own.
* **No separate rules service.** Rules are only ever read by intake when it evaluates a revision,
  so splitting them out would add a synchronous dependency for no isolation benefit.
* **No API gateway logic.** nginx only routes and enforces body size limits. Authentication is
  verified inside every service (defence in depth, no trusted network assumption).
* **Partner keys live in `partner`, but are replicated to `verification`** through full-state
  events, so a partner can be verified even when the partner service is down. The cost is that
  key revocation is eventually consistent (seconds). This trade-off is documented in `docs/SECURITY.md`.

## 2. Messaging model

### 2.1 Transactional outbox (every producer)

A service never publishes directly. In the **same database transaction** as its state change it
inserts the event into its `outbox` table. A relay loop (`packages/shared/src/messaging/outbox.ts`)
claims unpublished rows with `FOR UPDATE SKIP LOCKED`, publishes each with
`Nats-Msg-Id = event_id`, waits for the JetStream publish ack, then marks the row published.

| Crash point | What happens |
|---|---|
| Before commit | Neither state nor event exists. Nothing lost, nothing duplicated. |
| After commit, before publish | Row is unpublished; relay (this or another replica) publishes later. |
| After publish, before marking published | Relay publishes again with the same `Nats-Msg-Id`. JetStream's duplicate window (2 min) drops it. Beyond that window, the consumer's inbox drops it. |
| Broker down | Rows accumulate; the user's request already succeeded. Relay retries with backoff. |

### 2.2 Inbox (every consumer)

Each consumer handles a message inside one transaction that both performs the effect and inserts
`(consumer, event_id)` into `inbox`. A duplicate violates the primary key and the effect is
skipped. The message is acked **after** commit:

* crash after commit, before ack → redelivered → inbox hit → acked, no effect.
* crash before commit → redelivered → processed once.

### 2.3 JetStream policies

| Setting | Value | Reason |
|---|---|---|
| Streams | one per producing service: `INTAKE`, `WORKFLOW`, `CERT`, `NOTIFY`, `VERIFY`, `PARTNER`, `IDENTITY` (subjects `sp.<service>.>`) | Ownership is clear. Each stream can be sized and retained separately. |
| Retention | `limits`, `max_age` 7 days, file storage | JetStream is the **transport**, not the system of record. Postgres outboxes and the certificate journal are the durable record; 7 days covers any realistic outage. |
| Duplicate window | 2 minutes | Absorbs relay republish after a crash. |
| Consumers | durable pull consumers, `ack_policy: explicit`, `ack_wait` 30s, `max_deliver` 10, backoff 1s→5s→30s→2m… | A poison message stops after 10 tries. The consumer then records it in `dead_letters` and acks, so the stream is not blocked; it is visible on the ops endpoint. |
| Scaling | several replicas share one durable consumer (work distribution) | Every handler is idempotent and order-tolerant (§3), so this is safe. The **verification projector is the only exception**: it applies a total order and is single-leader (§4.2). |

## 3. Ordering and out-of-order events

Every event has an envelope:

```json
{ "eventId": "uuid", "type": "certificate.revoked", "aggregateType": "certificate",
  "aggregateId": "…", "aggregateVersion": 3, "position": 1042, "kind": "snapshot",
  "occurredAt": "…", "actor": { "userId": "…", "onBehalfOf": null, "delegationId": null },
  "traceparent": "00-…", "payload": { … } }
```

`kind` is either `snapshot` (the payload is the **complete** state of the aggregate after the
change) or `delta` (the payload only makes sense on top of the previous version).

| Consumer situation | Rule |
|---|---|
| `aggregateVersion <= lastApplied` | Duplicate or stale. Ack and skip. |
| `snapshot` and `aggregateVersion > lastApplied` | Apply. The gap does not matter because the snapshot is complete. |
| `delta` and `aggregateVersion == lastApplied + 1` | Apply. |
| `delta` and `aggregateVersion > lastApplied + 1` | **Gap.** Do not apply. NAK with delay. If it is still a gap after the redelivery budget, fetch the authoritative state from the producer's read API and replace local state (reconciliation). |

The only `delta` stream that matters is the **certificate journal**, and its consumer (the
verification projector) does not rely on per-aggregate versions at all. It applies by **global,
gapless journal position**, so it can never apply anything out of order (§4). All other
cross-service events are `snapshot` or *trigger* events (commands such as `batch.approved`, which
are idempotent by key, not by version).

**Delayed issuance cannot resurrect a revoked certificate:**
1. In the projector, `certificate.activated` at position 10 is ignored once `checkpoint >= 10`.
2. As a second guard, the projector enforces the lifecycle state machine. `REVOKED` and
   `SUPERSEDED` are terminal, so a transition out of them is rejected and raised as an alert,
   never applied.
3. Every other consumer that keeps certificate state (partner) uses `aggregateVersion` with
   snapshot semantics plus the same terminal-state guard.

## 4. Certificate revocation consistency (the most important guarantee)

### 4.1 The authoritative journal

`certificate.certificate_journal` is append-only (no UPDATE or DELETE grants are given to the
service role) and **gapless and commit-ordered**:

```sql
-- inside the same transaction that changes certificate state:
UPDATE journal_head SET position = position + 1 RETURNING position;  -- row lock
INSERT INTO certificate_journal (position, certificate_id, version, type, snapshot, …);
```

The single-row `journal_head` lock serializes appenders, so positions become visible in commit
order and a rolled-back transaction rolls back its position too (a sequence would leave holes and
could commit 11 before 10). At the target load of about 17 lifecycle changes per second, one row
lock is far from a bottleneck. The deployment plan explains how to shard it if it ever were.

### 4.2 The projector (verification)

* Exactly one projector instance is active, elected with `pg_try_advisory_lock` on the
  verification database. If the leader dies, its session ends, the lock frees, and another replica
  takes over.
* Input A, the fast path: a plain (non-durable) NATS subscription on `sp.cert.journal.>`. A message
  is only a *nudge* that carries the entry. For an entry at position `p`: if `p <= checkpoint`,
  skip; if `p == checkpoint + 1`, apply; if `p > checkpoint + 1`, catch up from the journal API
  first. Losing a nudge is harmless, which is why no durable consumer or ack is needed here.
* Input B, the source of truth: every 2 seconds the leader calls
  `GET certificate:/internal/journal?after=<checkpoint>&limit=500`, which returns events and the
  current `head`. It applies the events in order. **When it has caught up to the head it records
  `fresh_as_of = <time the request was sent>`.** It uses the send time, not the receive time,
  because the send time is a conservative lower bound on when the head was read.
* Events, the projection rows and the checkpoint are updated in **one transaction**.

### 4.3 Freshness rule

Let **Δ = `VERIFY_FRESHNESS_BUDGET_MS` (default 30 s)**. Every verification answer is computed as:

| Projection says | Freshness (`now - fresh_as_of <= Δ`) | Answer |
|---|---|---|
| `REVOKED` / `SUPERSEDED` | any | `REVOKED` / `SUPERSEDED` (terminal states can never become valid again, so a stale "no" is still correct) |
| `ACTIVE` | fresh | `VALID` |
| `ACTIVE` | **not fresh** | `UNVERIFIABLE` (HTTP 200, `retryAfterSeconds`) |
| not found | fresh | `NOT_FOUND` |
| not found | not fresh | `UNVERIFIABLE` (it might have been issued in the last Δ) |
| projection DB unreachable | — | `UNVERIFIABLE` (HTTP 503 for single checks, per-item for bulk) |

**Guarantee (default mode):** a certificate revoked or superseded at commit time `R` is never
reported `VALID` in a response generated at or after `R + Δ` (Δ = 30 s).
*Proof sketch:* `VALID` at time t requires `fresh_as_of ≥ t − Δ`. `fresh_as_of` is the send time
s of a journal read that found the projection caught up to the head, so every commit before s,
including R if R < s, was already applied. A VALID answer therefore implies R > s ≥ t − Δ, that
is, t < R + Δ.

**Open gap, stated exactly:** inside `[R, R + projection lag)` the default mode *can* still answer
VALID for a revoked or replaced certificate. Measured on the compose stack (10 revocations,
2026-11-28): the lag after the revoke call returned was 5–15 ms (median 8 ms), and 8 of 10
samples saw 1–2 stale VALID answers in that window. The lag only approaches Δ when the projector
cannot reach the certificate journal. That still meets "an employer checking a minute later is
told it is no longer valid", but not a literal reading of "never shown as genuine, anywhere".

**Closing it: `?consistency=strong`** (public `GET /api/verify/{n}?consistency=strong` and partner
`POST /api/partner/v1/verify?consistency=strong`). Every VALID / NOT_FOUND / UNVERIFIABLE answer is
confirmed against the certificate registry (`POST certificate:/internal/certificates/status`)
before it is returned. A revocation is visible the moment it commits. If the registry cannot be
reached, the answer is `UNVERIFIABLE`. Terminal answers are not re-checked: they cannot become
wrong. The trade-off is that strong mode depends on the certificate service and costs one extra
call. It is opt-in, so the default path keeps working through certificate-service outages.
Tests: `verification.test.ts` "N-4 window", "strong mode".

### 4.4 Cache races

Redis caches **only terminal rows** (REVOKED, SUPERSEDED), under `vcert:<generation>:<number>`
with TTL 10 s. Writes use a version compare-and-set Lua script. ACTIVE rows and misses are
**always** read from the projection, and ACTIVE entries found in the cache are ignored.

*Why:* an earlier version also cached ACTIVE rows. If the projector's post-commit cache write
failed (Redis hiccup), a stale ACTIVE entry could be served for up to the TTL even after the
projection said REVOKED: a second stale-VALID window on top of the projection lag. Caching only
answers that can never become wrong removes that window entirely. Regression test:
`verification.test.ts` "a stale ACTIVE entry in the cache can never produce VALID". Freshness is
never cached per entry; it is evaluated against the checkpoint row at answer time (cached
in-process for ≤1 s, which only makes it more conservative). If Redis is down, the cache is
bypassed and correctness is unaffected.

### 4.5 Failure matrix

| Failure | Verification behaviour |
|---|---|
| workflow (approvals) down | Unaffected. No dependency at all (moment 6). |
| intake / notification / partner / identity down | Unaffected. |
| NATS down | The projector keeps catching up through the journal API (input B). Answers stay fresh. Partner check logs accumulate in verification's outbox. |
| certificate service down or partitioned | Terminal answers keep working. After Δ, `VALID` and `NOT_FOUND` become `UNVERIFIABLE`. This is the deliberate CP choice for positive answers: the authority that could have revoked something is unreachable, so we must not vouch. |
| Redis down | Slower (no cache). Rate limiting degrades conservatively (§8). Correct answers. |
| verification DB down | `UNVERIFIABLE` everywhere. Verification replicas scale horizontally but share this database. Production uses a read replica per AZ (see DEPLOYMENT.md). |
| projector leader crash | Another replica takes the advisory lock within one poll interval. |

### 4.6 Availability vs consistency, stated plainly

For **negative** answers (revoked, replaced) we choose availability: they are safe to serve from
any stale copy, forever. For **positive** answers the default mode chooses bounded staleness
(the projection lag, milliseconds normally, never more than Δ) together with availability.
`UNVERIFIABLE` only appears if the certificate service is unreachable for more than 30 s, and
not when the approval side, the broker or Redis is down. Callers who cannot accept even
milliseconds of staleness use `?consistency=strong`, which is linearizable with the registry
and gives up availability when the registry is unreachable. The default is not strong because
moment 6 requires verification to keep answering while other parts fail; strong mode would make
every positive answer depend on the certificate service.

### 4.7 Rebuild (moment 11) while live events flow

`POST /internal/projection/rebuild` (ops only, internal token) records a request; the projector
leader picks it up. The projection is versioned by **generation**: every `cert_view` row has a
`generation`, and `projection_state.active_generation` says which one answers queries.
1. Create generation `g+1` with its own checkpoint at position 0.
2. Replay the journal from position 0 into `g+1` in pages. The live projector keeps applying new
   entries to generation `g` at the same time, so answers are unaffected.
3. Take the projector mutex (live applies pause), catch `g+1` up to the current head, and compute
   its digest at that position.
4. Compare it with `GET certificate:/internal/journal/digest?upto=P`, the authoritative state as
   of journal position P. **Only if they are equal** does one transaction set
   `active_generation = g+1`. Otherwise the old generation stays active and the mismatch is
   recorded in `projection_state.last_rebuild`. Old generations are deleted after a grace period.
   The test `services/verification/test/integration/verification.test.ts` (M-11 / T-13) revokes and
   issues certificates *during* a rebuild, then checks the digests and every answer.

Rebuild also covers "the data behind verification is lost": drop the database, start
verification, and it replays from position 0.

## 5. Certificate lifecycle

```mermaid
stateDiagram-v2
  [*] --> PENDING: batch.approved → issuance job created<br/>(number reserved, not public)
  PENDING --> ACTIVE: PDF stored + commit (journal: certificate.activated)
  PENDING --> VOID: issuance abandoned / original revoked before replacement ready
  ACTIVE --> REVOKED: state office cancels (journal: certificate.revoked)
  ACTIVE --> SUPERSEDED: replacement activated (journal: certificate.superseded)
  REVOKED --> [*]
  SUPERSEDED --> [*]
  VOID --> [*]
```

* Only `ACTIVE` is ever reported `VALID`. `PENDING` and `VOID` never enter the journal, so
  publicly they do not exist.
* `ACTIVE` requires the PDF object to exist (the commit happens only after the upload succeeds).
* **Never two valid at once**: partial unique index `UNIQUE (candidate_id, course_id) WHERE status
  = 'ACTIVE'`.
* **Never two concurrent replacements**: partial unique index `UNIQUE (candidate_id, course_id)
  WHERE status = 'PENDING'`.
* **Replacement** (corrections): approving a correction creates a new `PENDING` certificate (new
  number, `replaces_id = old`) and an issuance job. When its PDF is ready, **one transaction**
  conditionally updates the old row `ACTIVE → SUPERSEDED (superseded_by = new)`, then the new row
  `PENDING → ACTIVE`, and appends journal events at positions `p` (superseded) and `p+1`
  (activated). The order matters: the partial unique index is checked per statement, so the old
  one must leave `ACTIVE` first. If the old certificate was revoked in the meantime, the condition
  fails and the replacement becomes `VOID` (it is never activated). The projector applies both
  positions in one transaction, so no reader ever sees both valid. Applying them separately would
  only leave a moment where *neither* is valid, which is still safe.

## 6. Issuance workers (crash safety with fencing)

`issuance_jobs(certificate_id PK, status, lease_owner, lease_token, lease_expires_at, attempts)`

* **Claim**: `UPDATE … SET lease_token = lease_token + 1, lease_owner = $w, lease_expires_at = now()
  + 60s WHERE certificate_id IN (SELECT … WHERE status='PENDING' AND (lease_expires_at IS NULL OR
  lease_expires_at < now()) ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 10) RETURNING …`
* **Work**: render the PDF deterministically (fixed `CreationDate` = `issued_at`, so identical
  bytes every time), upload to the key `certificates/<certificate_id>.pdf`.
* **Commit (fenced)**: `UPDATE issuance_jobs SET status='DONE' WHERE certificate_id=$1 AND
  lease_token=$token` in the same transaction as the lifecycle change, the journal append and the
  outbox insert. **0 rows** means the lease was lost to another worker, so roll back and drop the
  result.

| Crash between | Outcome |
|---|---|
| claim → processing | Lease expires; another worker reclaims with token+1. |
| PDF upload → DB commit | Re-run uploads identical bytes to the same key (an idempotent overwrite), then commits. |
| (stale worker) upload → commit, after its lease was reclaimed | Fencing token mismatch, so its commit affects 0 rows and is discarded. |
| DB commit → event publish | Outbox row stays unpublished; the relay publishes it. |
| publish → outbox mark / consumer ack | JetStream dedup or consumer inbox. |

Faults are injected deterministically through a `FaultInjector` (named points such as
`after-claim`, `after-upload`, `before-commit`) in tests. The e2e suite also kills a real
container mid-batch.

## 7. Approvals: quorum, concurrency and delegation

```mermaid
stateDiagram-v2
  [*] --> DISTRICT_REVIEW: batch.revision.submitted
  DISTRICT_REVIEW --> QUALITY_REVIEW: quorum approvals & size >= threshold
  DISTRICT_REVIEW --> STATE_REVIEW: quorum approvals & size < threshold
  QUALITY_REVIEW --> STATE_REVIEW: quality approves
  STATE_REVIEW --> APPROVED: state approves (optional overrides)
  DISTRICT_REVIEW --> RETURNED: any officer sends back (reason)
  QUALITY_REVIEW --> RETURNED
  STATE_REVIEW --> RETURNED
  DISTRICT_REVIEW --> REJECTED: reject (reason)
  QUALITY_REVIEW --> REJECTED
  STATE_REVIEW --> REJECTED
  RETURNED --> [*]: centre creates a NEW revision
```

**Vote transaction** (READ COMMITTED with an explicit row lock, no serializable retries needed):

```
BEGIN;
SELECT … FROM approval_stages WHERE id=$stage FOR UPDATE;   -- serializes all actions on this stage
-- check: stage OPEN; actor role & district match; if acting on behalf, the delegation is valid NOW
INSERT INTO stage_votes(stage_id, actual_actor_id, represented_officer_id, delegation_id, …);
SELECT count(*) FROM stage_votes WHERE stage_id=$stage AND decision='APPROVE';
-- if count >= quorum: UPDATE approval_stages SET status='PASSED' …; INSERT next stage; INSERT outbox
COMMIT;
```

The row lock means the second officer's transaction waits for the first, then **sees the first
vote**. So "both commit, neither advances" is impossible, and so is "both advance" (the second sees
`status='PASSED'` and its vote is rejected with 409, or recorded as a late concurring vote, which
does not advance).

Constraints (final enforcement, even if application code is wrong):
* `approval_stages UNIQUE (batch_id, revision_no, stage_type)`: one stage instance per revision.
* `stage_votes UNIQUE (stage_id, actual_actor_id)`: one real person counts once.
* `stage_votes UNIQUE (stage_id, represented_officer_id)`: one officer's authority counts once.
  **Together they stop one person satisfying quorum twice** (once as themselves and once as a
  delegate), and stop a delegate and their principal both voting for the principal.

**Delegation** rows (`delegator, delegate, district, starts_at, ends_at, revoked_at`) are checked
inside the vote transaction with `FOR SHARE`. Revoking a delegation takes `FOR UPDATE` on the same
row, so a revocation and an in-flight vote serialize. Expired or revoked means 403. Every vote
records the actual actor, the represented officer, the delegation id, the timestamp, the district,
the batch revision and the rule version.

**SLA** (moment 9): each stage has `due_at`. A sweeper (SKIP LOCKED, so it is safe across
replicas) finds overdue stages:
1. If the assigned officer has an active delegation, reassign to the delegate.
2. Otherwise reassign to the district officer with the fewest open stages who has not already voted.
3. If it is still overdue after the escalation window, emit `workflow.stage.escalated` and flag
   it on the state office's "stuck" dashboard.

Each step is an idempotent conditional update with an outbox event.

## 8. Partner API protection

* **Weighted token bucket** in Redis (an atomic Lua script) per API key: **cost = number of
  certificate numbers in the request** (a 1,000-item bulk call costs 1,000). The defaults
  (capacity 5,000, refill 50/s, about 4.3 M/day) are configurable per partner. Over the limit
  returns 429 with a `Retry-After` computed from the deficit.
* **Redis unavailable**: each replica falls back to a local bucket with
  `capacity / VERIFY_REPLICAS_HINT` and the same divided refill, and caps bulk size at 100. The
  global limit is then never exceeded, at the price of being stricter than necessary. This is the
  conservative choice.
* **Isolation from public traffic**: separate routers with **separate bounded concurrency
  semaphores** (partner 8 in flight, public 32), separate DB pools, and a per-IP token bucket on
  the public endpoint. In compose, `verification-public` and `verification-partner` are two
  containers of the same image with different `VERIFY_ROLE`, so a flood of partner traffic cannot
  starve public CPU. Bulk lookups are one indexed `= ANY($1)` query.
* Body limit 256 KB (nginx and Express), max 1,000 numbers per request, schema-validated.

## 9. Notifications: cross-channel effectively-once delivery

### 9.1 Provider contract (what the stand-ins implement and what we require of a real provider)

| Capability | Required behaviour | Real-world note |
|---|---|---|
| `send(clientRef, to, body, ttlSeconds)` | Dedup by `clientRef` for ≥24 h: a resend returns the original `providerMessageId`. | Several Indian SMS aggregators support client message IDs. The WhatsApp Cloud API does not natively dedup, so a BSP wrapper is required. |
| `status(clientRef)` | Returns `NOT_FOUND / ACCEPTED / SENT / DELIVERED / FAILED / EXPIRED`. | Reconciliation endpoint. |
| TTL | A message not delivered within `ttl` is **guaranteed never to be delivered** and ends `EXPIRED`. | SMS validity period; WhatsApp BSP message expiry. |
| Callbacks | May arrive late, duplicated or out of order; carry `providerMessageId`, `status`, `occurredAt`. | Normal. |

The stand-ins (`stubs/providers`) implement this, with chaos knobs (failure rate, timeout rate
where the message *was* accepted, callback delay, duplicate callbacks, out-of-order callbacks,
offline mode), set per provider at runtime through `POST /_chaos`.

### 9.2 State machine (one row per certificate, `UNIQUE(certificate_id)`)

```mermaid
stateDiagram-v2
  [*] --> QUEUED
  QUEUED --> WA_SENDING: attempt recorded BEFORE the call (clientRef = d:wa:n)
  WA_SENDING --> WA_ACCEPTED: provider accepted
  WA_SENDING --> WA_UNKNOWN: timeout / 5xx (ambiguous)
  WA_UNKNOWN --> WA_ACCEPTED: status() = ACCEPTED|SENT
  WA_UNKNOWN --> WA_SENDING: status() = NOT_FOUND (resend same clientRef, dedup-safe)
  WA_ACCEPTED --> DELIVERED: receipt / status() = DELIVERED
  WA_ACCEPTED --> WA_FAILED: receipt / status() = FAILED|EXPIRED
  WA_ACCEPTED --> WA_ACCEPTED: past expiry but status() not terminal → keep reconciling, never send SMS
  WA_FAILED --> WA_SENDING: attempts < 3 (new clientRef d:wa:n+1)
  WA_FAILED --> SMS_SENDING: attempts exhausted
  SMS_SENDING --> SMS_ACCEPTED
  SMS_SENDING --> SMS_UNKNOWN
  SMS_UNKNOWN --> SMS_ACCEPTED
  SMS_UNKNOWN --> SMS_SENDING
  SMS_ACCEPTED --> DELIVERED
  SMS_ACCEPTED --> SMS_FAILED
  SMS_FAILED --> SMS_SENDING: retry with backoff until give_up_at (24 h)
  SMS_FAILED --> EXHAUSTED: give_up_at passed → state-office queue, manual resend
  DELIVERED --> [*]
```

Rules that give effectively-once:
1. **SMS is only sent after WhatsApp has reached a definitive non-delivery** (`FAILED` or `EXPIRED`,
   both of which the contract makes final). An ambiguous WhatsApp state (`UNKNOWN`, or `ACCEPTED`
   without a terminal status) never triggers SMS. We reconcile instead.
2. **No new attempt on a channel while an earlier attempt could still deliver**, by the same rule.
3. Retries of an ambiguous send reuse the **same** `clientRef`, so provider dedup makes them safe.
4. Receipts are stored with `UNIQUE(provider, provider_message_id, status)` (duplicates are
   dropped) and applied with **status precedence** (`ACCEPTED < SENT < DELIVERED`; `FAILED` and
   `EXPIRED` are terminal). A late `SENT` after `DELIVERED` is ignored.
5. A `DELIVERED` receipt for an attempt that was already judged failed is a **contract violation**.
   It is recorded as `delivery_anomalies`, counted on a metric and alerted. It is never silently
   merged.
6. Failure classification: a timeout, a reset, or HTTP 500/502/504 is **ambiguous** (reconcile
   first). A refused connection, HTTP 503/429 or a 4xx is a **definite non-acceptance**
   (`*_FAILED`), which can move on.
7. Both providers down: each attempt fails definitively and is retried with capped exponential
   backoff. WhatsApp gets 3 attempts, then SMS is retried until `give_up_at` (24 h), then
   `EXHAUSTED`. Nothing is lost while waiting, and the candidate can download the PDF from the
   portal at any time. A per-provider circuit breaker is **not implemented**: backoff bounds the
   load on a failing provider (see the limitations in README).

**Claim:** under this provider contract, each certificate is announced through exactly one
successful channel. Without the TTL guarantee from a real provider we only claim *at-least-once,
with duplicate deliveries detected and counted*. Note that the certificate itself is single
regardless: messages carry a link to the one certificate number, so a duplicate message never
creates a second certificate.

## 10. Partner subscriptions and webhooks

* When a partner checks a certificate, verification writes `partner.check.recorded {partnerId,
  certificateId, observedVersion}` to its **own outbox** (batched per bulk request), so this works
  without the broker.
* `partner` keeps `cert_state(certificate_id, version, status, replaced_by)` from journal events
  (snapshot semantics plus the terminal guard) and `subscriptions(partner_id, certificate_id,
  observed_version)`.
* **Race-free notification**. Both handlers take `SELECT … FROM cert_state WHERE certificate_id=$1
  FOR UPDATE` (upserting a placeholder row first):
  * *On lifecycle event v*: update `cert_state`. For every subscription with `observed_version <
    v` and no webhook yet for this event, insert a webhook job.
  * *On subscription (observed v_o)*: upsert the subscription. If `cert_state.version > v_o` and
    the current status is `REVOKED` or `SUPERSEDED`, insert a webhook job for that latest event
    immediately.
  Because both paths serialize on the same row and each compares versions, the webhook is created
  whichever arrives first.
* Webhook jobs (`UNIQUE(partner_id, event_id)`) are persisted independently of partner
  availability, delivered with exponential backoff and jitter for up to 72 h, then `DEAD`.
  Ops endpoints list them and redeliver `DEAD` jobs manually (`POST
  /partners/webhooks/:id/redeliver`).
* Signature: `X-SkillPass-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>` and
  `X-SkillPass-Event-Id`. Partners reject a timestamp older than 5 minutes (replay protection) and
  dedup by event id. Reference verification code is in `docs/api/WEBHOOKS.md`.
* SSRF: endpoints must be `https` (except hosts listed in `WEBHOOK_ALLOWED_HOSTS`, used for the
  local stub), DNS is resolved at send time and private, loopback and link-local ranges are
  rejected, redirects are not followed, and there is a 5 s timeout.

## 11. Real-time updates (SSE)

`GET /api/workflow/stream` with the JWT passed as a query `access_token` (EventSource cannot send
headers; the token is short-lived). It subscribes to NATS core subjects (it does not need
durability) and forwards **only events within the caller's scope** (centre id, district id, the
candidate's own certificates, state office sees all), as `{resource, id, version}` hints. The
client **refetches authoritative state** on every hint and on every (re)connect, so a missed hint
costs at most a stale screen until the next hint or reconnect. There is a heartbeat every 15 s.
If the stream is down, the client polls every 15 s.

## 12. Candidate identity

* Centres supply `id_type` and `id_number` (for example an Aadhaar reference or a mission
  enrolment ID) per candidate. Intake stores `identity_key = HMAC-SHA256(IDENTITY_PEPPER,
  normalize(id_type:id_number))`, **never the raw ID**, with `UNIQUE(identity_key)`.
* The same person registered by two centres resolves to **one** `candidate_id`, so a second
  registration cannot get around the one-certificate rule.
* Repeat enrolment: allowed, because a candidate may retake a course. At upload, intake warns if
  it has seen an `ACTIVE` certificate for that candidate and course (best-effort, from journal
  events). The **certificate database is the final enforcer**: issuance for a candidate who
  already holds an `ACTIVE` certificate for that course ends as `SKIPPED_ALREADY_CERTIFIED`
  (recorded and visible), never as a second certificate.
* A revoked certificate does not block a future legitimate one (the partial index only covers
  `ACTIVE` and `PENDING`).
* Corrections change the name *on the certificate* (a new certificate) and record the change. The
  candidate identity (`candidate_id`) never changes.

## 13. Batch revisions and rule versions

* Rule versions are immutable rows `(course_id, version, rules jsonb, effective_from,
  created_by)`. A change creates version n+1. Nothing ever updates a version.
* A batch has many **revisions**. A revision is editable while `DRAFT`. **On submission it becomes
  immutable** and pins the rule version current at that instant, and its evaluations (per
  candidate, with reasons) are stored against it.
* Sending back closes that revision as `RETURNED`. The centre's fix creates **revision n+1**
  (copied from n, then edited), which on submission pins the rule version current *then*.
* So "frozen" means: **each submitted revision is judged forever by its own rule version.** A
  resubmission is a new revision, not a mutation, and every revision's evaluations and votes are
  kept. Policy rationale: a sent-back batch was never decided, so it is decided under the rules in
  force when it is actually decided. This is recorded in `docs/ASSUMPTIONS.md`.

## 14. Observability

* OpenTelemetry SDK in every service (HTTP, Express and pg auto-instrumentation), exporting OTLP
  to Jaeger.
* `traceparent` is copied into the event envelope and NATS headers. Consumers start a span linked
  to it, so one trace follows a batch from submission to the delivered WhatsApp message and
  through to the partner webhook.
* pino JSON logs with `traceId`, `batchId`, `certificateId`, `eventId`. Phone numbers, OTPs,
  tokens, API keys and identity numbers are redacted.
* `GET /api/<svc>/internal/timeline/<entity>`: each service returns its own events for an entity.
  The web app's timeline view merges them (ordered by time) for batches and certificates.
