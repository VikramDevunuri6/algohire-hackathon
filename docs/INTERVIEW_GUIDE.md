# Interview Guide

How to explain and defend the implemented system. Each answer says **what**, **why**, and **where
the proof is**. Read ARCHITECTURE.md for the full design.

---

## 1. The 60-second pitch

Seven services, each owning one invariant in its own database.
- A centre uploads a batch to **intake**, which evaluates it against a versioned rule.
- **workflow** runs the approvals with a locked quorum.
- **certificate** issues one certificate per qualifying candidate, writing every lifecycle change
  to a gapless, append-only journal.
- **verification** is a read model rebuilt from that journal. It answers "valid" only when it can
  prove it is fresh, so a cancelled certificate is never shown as genuine, and it keeps answering
  when the rest is down.
- **notification** delivers on WhatsApp, or SMS when WhatsApp definitely failed, effectively once.
- **partner** sends signed webhooks to every portal that checked a certificate that later changed.

All communication is outbox → NATS JetStream → inbox, so a crash anywhere loses or duplicates
nothing.

## 2. Walk one certificate through the system (the video path)

1. **`POST /api/intake/batches/:id/submit`** (`intake.ts submit`). One transaction:
   - lock the batch row;
   - evaluate every candidate against the **current** rule version;
   - store the evaluations and pin `rule_version_id` on the revision;
   - insert `revision.submitted` into the **outbox**.

   The HTTP call returns. The relay publishes to JetStream with `Nats-Msg-Id = eventId`.
2. **workflow consumer** (`handleOnce`). The inbox row and the effect commit together, which opens
   the DISTRICT_REVIEW stage and assigns the least-loaded officer.
3. **Two officers approve** (`workflow.ts decide`):
   - `SELECT … FOR UPDATE` on the stage → check authority (and the delegation, *now*) → insert vote
     → count → when quorum is reached, close the stage, open STATE_REVIEW and emit, all in one
     transaction;
   - the state office approves → `batch.approved` lists each candidate with `qualified` and any
     override.
4. **certificate consumer** (`certificates.ts onBatchApproved`):
   - for each eligible candidate, insert a PENDING certificate (unpredictable number, issuance key
     `batch:<b>:<c>`) and an issuance job;
   - ineligible candidates are recorded as skipped.
5. **Issuance worker** (`worker.ts`):
   - claim a job with a lease and fencing token;
   - render the deterministic PDF and upload it to `certificates/<id>.pdf`;
   - fenced commit: job DONE + certificate ACTIVE + **journal append** (position n) + outbox, in one
     transaction.
6. **Verification projector** (`projector.ts`):
   - the NATS nudge for position n arrives; if `n == checkpoint+1`, apply it;
   - the 1-second poll of the journal confirms it is caught up and sets `fresh_as_of`;
   - `GET /api/verify/<number>` → VALID (masked name).
7. **Notification** (`dispatcher.ts`):
   - `journal.activated` → delivery row;
   - attempt recorded → WhatsApp send → accepted → delivery receipt → DELIVERED.
8. **Revocation** (`POST /certificates/:id/revoke`):
   - row lock → REVOKED → journal n+1 → the projector applies it within ~1 s → verify says REVOKED;
   - **partner** sees the journal event and every subscription with an older observed version →
     signed webhook job → retried until the portal answers.

**Failure for the video:** `docker compose stop workflow`, then verify the certificate (still
correct), then start it again. Or kill `certificate` during a 75-candidate batch and show that it
finishes with 75 certificates and 75 messages.

## 3. Likely questions

### Architecture

**Why these service boundaries?**
Each invariant must live in one database, where a constraint or row lock enforces it cheaply:
- one valid certificate → certificate;
- advance once → workflow;
- verification must survive everything → its own rebuildable store.

Splitting differently would need distributed locking or sagas *for the invariant itself*.

**Why not one database?**
The brief requires each service to own its data, and the separation is real: separate databases
and separate roles, so `intake_app` cannot even connect to `certificate`.

**Why is SSE inside workflow and not its own service?**
It owns no data, and most live UI state is workflow state. A separate service is one more
deployable for no isolation gain. If workflow is down, the UI polls.

### Messaging

**What guarantees do you give for events?**
At-least-once into the stream, effectively-once into effects:
- outbox in the producer's transaction (never lost);
- JetStream dedup on `Nats-Msg-Id` for 2 minutes;
- consumer inbox `(consumer, eventId)` primary key in the effect's transaction (never applied twice).

Tests T-2 and T-3 in `packages/shared/test/integration/messaging.test.ts`.

**What if the broker is down?**
Writes still succeed; events wait in outboxes. Verification keeps fresh because the projector polls
the journal over HTTP; NATS is only a nudge. E2E test T-1 stops NATS during approval.

**How do you handle out-of-order events?**
Each event is a *snapshot* (full state, apply if newer), a *trigger* (idempotent by business key)
or a *delta*. The only delta stream that matters is the certificate journal, and it is applied
strictly by gapless position: anything at or below the checkpoint is skipped, and a gap is filled
from the journal API before applying. Terminal states can never be left. Test T-14.

**Why a single-row lock for journal positions instead of a sequence?**
Sequences can commit 11 before 10 and leave holes on rollback. A follower would then either skip
10 forever or wait forever. The `journal_head` row lock makes positions commit in order with no
holes. At about 17 appends/s it is far from a bottleneck (ADR-0003).

### Verification consistency

**Can a revoked certificate ever show as VALID?**
Yes, in the default mode, for the projection lag: measured 5–15 ms on the compose stack, and
never at or after R + Δ (30 s). Say it plainly; it is a documented open gap. `?consistency=strong`
closes it by asking the registry, at the price of depending on the certificate service. ACTIVE
rows used to be cached too, which allowed up to 10 s more; we removed that.
- **Revoked answers:** REVOKED/SUPERSEDED are always returned, even from a stale copy, because they
  can never become wrong.
- **VALID answers:** returned only if `now − fresh_as_of ≤ 30 s`. `fresh_as_of` is the *send time*
  of a journal read that proved we had applied up to the head.
- **Otherwise:** the answer is UNVERIFIABLE.
- **Cache:** only terminal rows are cached, so the cache can never produce VALID.

Tests: M-7, T-7, "N-4 window", "stale ACTIVE cache entry", "strong mode".

**Isn't UNVERIFIABLE an availability failure?**
Only when the certificate authority itself has been unreachable for more than 30 s. That is the
CAP trade-off made explicit: vouching for something we cannot check would be wrong.
Approval, broker and Redis outages do not cause it (ADR-0004).

**How does rebuild work while events keep arriving?**
- Write generation g+1 from position 0 while the projector keeps updating g.
- Pause the live applies (mutex), catch g+1 up to the head, and compare its digest with the
  certificate service's digest at that exact position.
- Only if they are equal, one transaction switches `active_generation`.

Test M-11 / T-13 revokes certificates *during* the rebuild.

### Approvals

**Two officers click approve at the same instant. Walk me through it.**
Both transactions run `SELECT … FROM approval_stages WHERE id = $1 FOR UPDATE`, and the second
blocks. The first inserts its vote, counts 1 of 2 and commits. The second wakes, sees status OPEN,
inserts its vote, counts **2**, advances and commits. Without the lock, both would count 1 under
READ COMMITTED and neither would advance. I proved that by deleting the lock and watching the test
fail.

**Why not SERIALIZABLE?**
It would also be correct, but it needs retry loops and aborts under contention. A targeted row lock
on the one row everyone contends on is simpler and deterministic. `withRetry` exists for deadlocks
anyway.

**Can one officer approve twice through a delegation?**
No. There are unique constraints on `(stage, actual_actor)` and on `(stage, represented_officer)`.
Using delegated authority after voting yourself, or your principal voting after you used their
authority, both violate one of them.

**What if a delegation expires while someone is approving?**
It is checked inside the vote transaction against database time with `FOR SHARE`. A revocation
takes `FOR UPDATE` on the same row, so the two serialize. Test T-11.

**Rule changes mid-flight?**
Each submitted revision pins its rule version. A send-back creates a new revision, judged by the
rule in force at resubmission, and old revisions keep their evaluations (A-1, test M-2).

### Issuance

**The worker crashes halfway through 75. What happens?**
Each candidate is its own job.
- Finished jobs are committed.
- Jobs the dead worker claimed have expired leases and are reclaimed with a new fencing token.
- The PDF is deterministic at a fixed key, so re-uploading is harmless.
- The commit is fenced, so a zombie worker's commit affects 0 rows.

Tests: M-5 (fault points), T-5 (fencing), and the e2e test killing the container.

**How do you guarantee one valid certificate per candidate and course?**
- A partial unique index on `(candidate_id, course_id) WHERE status = 'ACTIVE'`, plus one on
  PENDING.
- A stable candidate identity (HMAC of the ID) across centres.
- The issuance key per batch and candidate.
- Replacement retires the old certificate before activating the new one, in the same transaction.

The test even tries a raw SQL insert of a second ACTIVE certificate.

### Notification

**How do you avoid sending both a WhatsApp and an SMS?**
- SMS is used only after WhatsApp reaches a *definitive* non-delivery: FAILED, EXPIRED, or a
  definite refusal (503, connection refused, 4xx).
- A timeout or a 500 is *ambiguous*: we ask the provider (`status(clientRef)`) and, if it never
  arrived, resend with the **same** clientRef (provider dedup).
- The attempt is recorded before the call, so a crash mid-call is reconciled too.

Test T-6: every WhatsApp call times out after being accepted, and zero SMS are sent.

**Is that exactly-once?**
Effectively-once *under the provider contract*: dedup by client ref, a status query, and a
guarantee of no delivery after the TTL. Real WhatsApp needs a BSP offering those. Without them we
claim at-least-once and record duplicates as anomalies.

**Out-of-order or duplicate receipts?**
Receipts are deduplicated by `UNIQUE (channel, client_ref, status)` and applied by precedence
(ACCEPTED < SENT < final). Every transition is version-guarded against the dispatcher.

### Partners

**A partner checks a certificate at the same moment it is revoked. Could it miss the webhook?**
No. The "checked" handler and the "revoked" handler both lock the same `cert_state` row and compare
versions:
- revocation first → the check sees `version > observed` and creates the job;
- check first → the revocation finds the subscription and creates the job.

Test: 30 concurrent rounds, exactly one job each.

**How does a partner trust the webhook?**
`X-SkillPass-Signature: t=…,v1=HMAC-SHA256(secret, t.body)`, a 5-minute tolerance, and an event id
for dedup. Reference code is in docs/api/WEBHOOKS.md.

**SSRF?**
https only, private and loopback IPs rejected, DNS re-checked at send time, no redirects.

**Rate limits?**
A token bucket in Redis (atomic Lua, Redis clock) where cost = number of lookups. Without Redis,
each replica gets 1/N of the limit and bulk is capped at 100, so it is never looser than the
global limit. Public and partner traffic run on separate replicas with separate bulkheads.

### Security

**How do services trust each other's users?**
An RS256 JWT verified locally with the public key (no call to identity), plus scope checks on
every resource. Out-of-scope reads return 404.

**Where is personal data exposed?**
- Public: masked name only.
- Partners: name *match* only.
- PDFs: behind authorization and a 5-minute signed link from a private bucket.
- Logs: redacted.
- SSE: hints without payloads.

### Operations

**How do you trace a batch end to end?**
OpenTelemetry auto-instruments HTTP, Express and pg. The trace context travels in every event
envelope and the consumer continues it. In Jaeger, one trace shows intake → workflow → certificate
→ notification. Per-entity history endpoints exist too (`/api/workflow/batches/:id/history`,
issuance view, delivery attempts).

**What breaks first at results-day scale?**
- Issuance worker I/O (the S3 PUT and the commit, ~15–20 jobs/s per worker): scale out.
- The WhatsApp BSP tier.

The journal lock and the database are far from their limits (DEPLOYMENT.md §4).

## 4. Honest weaknesses to volunteer

* Positive verification depends on reaching the certificate service (by design).
* No circuit breaker in notification; backoff only.
* Key revocation is eventually consistent (seconds); JWTs cannot be revoked early.
* The UI and the OTP flow have no automated tests.
* No full-scale load test.

## 5. Where everything is

| Topic | File |
|---|---|
| Outbox / inbox / consumer loop | `packages/shared/src/messaging/{outbox,inbox,bus}.ts` |
| Rules and CSV | `services/intake/src/{rules,csv,intake}.ts` |
| Quorum, delegation, SLA | `services/workflow/src/workflow.ts` |
| SSE | `services/workflow/src/stream.ts` |
| Journal | `services/certificate/src/journal.ts` |
| Worker with fencing | `services/certificate/src/worker.ts` |
| Revoke and corrections | `services/certificate/src/certificates.ts` |
| Projector and rebuild | `services/verification/src/projector.ts` |
| Freshness and partner auth | `services/verification/src/verifier.ts` |
| Rate limits | `services/verification/src/ratelimit.ts` |
| Delivery state machine | `services/notification/src/dispatcher.ts` |
| Webhooks and SSRF | `services/partner/src/partner.ts` |
| Provider stand-ins | `stubs/providers/src/providers.ts` |
