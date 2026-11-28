# SkillPass — Certificate Issuance and Verification Platform

Decides who qualifies for a skills certificate, gets it to the candidate's phone reliably, and lets
anyone (a person or a machine) check that it is genuine, including while parts of the system are
failing.

> **Run it:** `docker compose up --build -d`, then open http://localhost:8080 (demo data loads
> automatically). See **[SETUP.md](SETUP.md)**. Production plan: **[DEPLOYMENT.md](DEPLOYMENT.md)**.

---

## 1. Requirements note

The full note is [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md). Decisions where the brief was
unclear are in [docs/ASSUMPTIONS.md](docs/ASSUMPTIONS.md).

**What the programme office is really asking for**, reduced to the properties that decide the
design:

1. **Decisions are fair and provable.** Eligibility comes from versioned rules held as data. Every
   decision records who, when, on whose authority and under which rule version. Nobody acts at
   someone else's step, including through an expired hand-over.
2. **Issuance is exact.** Exactly one valid certificate per qualifying candidate per course, never
   two, never for an ineligible candidate without a recorded override. This holds through crashes,
   retries and duplicate events.
3. **Delivery is effectively once.** WhatsApp first, SMS only when WhatsApp *definitely* failed,
   even with providers that time out, lie late and send duplicate receipts.
4. **Verification never vouches for a cancelled certificate** and keeps answering when everything
   else is down. Where those two conflict, it says "can't confirm right now" rather than guess.
5. **Nothing waits on a human chasing it.** Officer queues have deadlines; overdue work moves to
   a delegate, then a colleague, then the state office.

**Key interpretations** (all in ASSUMPTIONS.md):
* A submitted batch revision is frozen with the rule version in force at submission. A sent-back
  batch is fixed as a *new revision* judged by the rules current at resubmission. History is never
  rewritten.
* "More than one officer" means 2 distinct people *and* 2 distinct authorities, so one person
  using a delegation cannot count twice.
* "Big batch" means 50 or more candidates. Only the state office can override eligibility, and
  only with a reason.
* Candidates are one identity across centres (HMAC of their ID), so registering at two centres
  cannot produce two certificates.
* Public checks show only status, masked name, course and date. Partners can confirm a name they
  already hold, but never receive ours.

## 2. What I built first, and why

Depth over breadth. I built the core consistency path first and proved it before anything else:

1. **Messaging spine** (outbox → JetStream → inbox), tested against real Postgres and NATS for
   duplicate publication and crash-before-ack. Every other guarantee depends on it.
2. **Intake → workflow → certificate → verification**: the vertical slice that the moments
   M-1, M-2, M-3, M-5, M-6, M-7, M-8 and M-11 run through, ending with an end-to-end test on the
   real container stack.
3. Then the two unreliable edges, **notification** and **partner webhooks**, then delegation and
   SLA, live updates, and last a deliberately plain UI.

## 3. Architecture

```mermaid
flowchart LR
  subgraph Clients
    WEB[Web app: centre / officer / state / candidate]
    PUB[Public: browser, QR]
    PORTAL[Partner portals: API key]
  end
  GW[gateway<br/>nginx]
  WEB & PUB & PORTAL --> GW
  GW --> ID[identity] & IN[intake] & WF[workflow + SSE] & CE[certificate] & NO[notification] & PA[partner]
  GW --> VP[verification-public] & VPP[verification-partner]

  IN -- revision.submitted --> WF
  WF -- revision.status_changed --> IN
  WF -- batch.approved --> CE
  CE -- journal.activated/revoked/superseded --> VP & VPP & NO & PA & IN
  VP & VPP -. "journal catch-up + freshness (HTTP)" .-> CE
  VPP -- partner.checked --> PA
  PA -- key.changed --> VP & VPP
  IN -- candidate.upserted --> ID & NO
  ID -- user.upserted --> WF
  NO --> WA[WhatsApp stand-in] & SMS[SMS stand-in]
  PA --> HOOK[partner portal stand-in]
  CE --> S3[(private S3)]
```

Every service owns its own PostgreSQL database and credentials. Events travel through **NATS
JetStream**. Redis is an accelerator (cache, rate limits) with a degraded path for every use.
The full design, with failure matrices, is in **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

### Service boundaries

| Service | Owns | The invariant it protects |
|---|---|---|
| identity | staff accounts, candidate OTP login, signing key | only real people get tokens; others verify tokens locally |
| intake | courses, **immutable rule versions**, batches, **immutable revisions**, candidate identity, evaluations | all-or-nothing uploads; every evaluation tied to a rule version |
| workflow | stages, votes, delegations, SLA, overrides; live updates (SSE) | a batch advances exactly once; nobody counts twice |
| certificate | registry, **gapless append-only journal**, issuance jobs, corrections, PDFs | one ACTIVE certificate per candidate and course; never two valid at once |
| notification | cross-channel delivery state machine | one successful channel per certificate |
| verification | rebuildable read model (public and partner replicas) | never VALID for a cancelled certificate; always answers |
| partner | partners, hashed API keys, subscriptions, signed webhook jobs | every partner that saw a certificate hears about its cancellation |

Why these boundaries: each invariant sits inside **one** database, where a constraint or a row
lock can enforce it, instead of needing a distributed protocol. Verification is split off because
it must keep working when everything else is down, so it depends only on its own database and,
for freshness, on the certificate journal ([ADR-0001](docs/adr/0001-service-boundaries.md)).

### Events between services

The full catalogue is in [docs/EVENTS.md](docs/EVENTS.md). Every event carries an envelope (id,
aggregate version, kind = snapshot / delta / trigger, actor, trace context). Consumers dedup by
inbox and order by version, and the certificate journal by gapless position.

## 4. Key technical decisions

| Decision | Why | Where |
|---|---|---|
| **Transactional outbox + idempotent inbox** in every service | "No event lost or acted on twice across restarts" becomes a database property, not a broker property | `packages/shared/src/messaging/` |
| **NATS JetStream** as transport, **Postgres as the record** | replay, dedup window and redelivery in one small binary; the outbox and journal survive broker loss | [ADR-0002](docs/adr/0002-nats-jetstream-with-outbox.md) |
| **Gapless journal** via a single-row lock instead of a sequence | followers can tell "late" from "missing" and apply strictly in commit order | [ADR-0003](docs/adr/0003-gapless-journal.md) |
| **Freshness-gated verification** | terminal answers always served; VALID only if the projection was confirmed caught up within 30 s, otherwise `UNVERIFIABLE`. Worst case 40 s, typically < 1 s | [ADR-0004](docs/adr/0004-verification-freshness.md) |
| **Projector as a single leader** (advisory lock) that polls the journal, with NATS as a nudge | correct even if every broker message is lost; failover in ~2 s | `services/verification/src/projector.ts` |
| **Rebuild into a new generation**, digest-checked, atomic swap | rebuild while live events keep arriving, with proof the result matches the authority | same |
| **Row lock on the approval stage** for vote + count + advance | "both voted, neither advanced" and "advanced twice" are both impossible (mutation-tested) | `services/workflow/src/workflow.ts` |
| **Unique (stage, actual actor) and (stage, represented officer)** | one person cannot satisfy quorum twice through delegation | workflow schema |
| **Leases + fencing tokens** for issuance; deterministic PDFs at stable keys | a crashed or stalled worker can neither leave gaps nor commit stale work | `services/certificate/src/worker.ts` |
| **Partial unique indexes** (one ACTIVE, one PENDING per candidate and course) | the database is the last line of defence for N-2 | certificate schema |
| **Cross-channel delivery state machine with reconciliation** | ambiguity is resolved by asking the provider, never by blind fallback | [ADR-0005](docs/adr/0005-notification-effectively-once.md) |
| **Per-certificate lock shared by "checked" and "revoked" handlers** | a partner webhook cannot be missed whichever event is processed first | `services/partner/src/partner.ts` |
| **Weighted token bucket** (cost = lookups), conservative fallback without Redis, separate public and partner replicas | a 1,000-number call costs 1,000; one portal cannot slow anyone else | `services/verification/src/ratelimit.ts` |
| **SSE in workflow** with hints only (no payloads) and refetch on reconnect | no extra service; nothing private leaks through the stream | `services/workflow/src/stream.ts` |

## 5. Tests

**101 automated tests: 99 pass and 2 opt-in full-length tests pass in their own runs** (13 unit,
76 integration against real Postgres, NATS, Redis and S3, 10 end-to-end on the running stack that
stop, kill and restart containers, plus a 10-minute workflow outage and a 1-hour partner downtime on
real time). Final run: an isolated fresh clone. The matrix
from every brief requirement to its test is in
[docs/REQUIREMENTS_TRACEABILITY.md](docs/REQUIREMENTS_TRACEABILITY.md); the approach is in
[docs/TEST_STRATEGY.md](docs/TEST_STRATEGY.md).

Highlights:
- two officers approving at the same instant, 20 rounds;
- 75 issuances with the certificate container killed halfway;
- WhatsApp timing out after accepting (zero SMS sent);
- full provider chaos, where each phone still receives exactly one message;
- a revocation racing a partner check, 30 rounds;
- a rebuild while revocations are happening;
- Redis, NATS and the approval service stopped mid-flow.

## 6. Repository map

```
packages/shared   messaging (outbox, inbox, bus), auth, db, leader election, logging, crypto
services/*        identity, intake, workflow, certificate, notification, verification, partner
stubs/providers   WhatsApp, SMS and partner-portal stand-ins with chaos settings
web               React + Vite UI (plain, functional)
scripts           demo data seed (runs automatically in compose)
tests             shared test helpers, e2e suites
infra             postgres roles, gateway, S3 config
docs              architecture, requirements, events, database, security, tests, ADRs, API (OpenAPI)
```

## 7. Documentation index

| Document | Contents |
|---|---|
| [SETUP.md](SETUP.md) | fresh clone → running system → tests → failure drills |
| [DEPLOYMENT.md](DEPLOYMENT.md) | production architecture, scaling, failure handling, cost |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | design of record, consistency mechanisms, failure matrices |
| [docs/EVENTS.md](docs/EVENTS.md) | event catalogue and consumer rules |
| [docs/DATABASE_DESIGN.md](docs/DATABASE_DESIGN.md) | tables, constraints, concurrency patterns |
| [docs/SECURITY.md](docs/SECURITY.md) | controls and their status |
| [docs/api/](docs/api/README.md) | OpenAPI spec, webhooks and signature verification |
| [docs/adr/](docs/adr) | architecture decision records |
| [docs/AI_USAGE.md](docs/AI_USAGE.md) | where AI was used and how its output was checked |
| [docs/INTERVIEW_GUIDE.md](docs/INTERVIEW_GUIDE.md) | how to explain and defend each decision |
| [PROGRESS.md](PROGRESS.md) | phase tracker and verification log |

## 8. Known bugs, limitations and next steps

Being explicit about what is **not** done or not proven:

* **Open gap (N-4), default verification mode:** for a few milliseconds after a revocation or
  replacement commits (measured 5–15 ms; at most 30 s if verification cannot reach the
  certificate journal), a check can still say VALID. `?consistency=strong` closes this by
  confirming with the registry, at the cost of depending on the certificate service. It is
  opt-in so the default keeps answering during outages (ARCHITECTURE §4.3, ADR-0004).
* **Verification needs the certificate service for positive answers.** If it is unreachable for
  more than 30 s, VALID becomes UNVERIFIABLE (by design, ADR-0004).
* **Effectively-once delivery depends on the provider contract** (client-reference dedup, status
  query, TTL expiry). Real WhatsApp needs a BSP that offers this. Without it, the guarantee is
  at-least-once with duplicates detected as anomalies.
* **No per-provider circuit breaker.** Exponential backoff bounds the load on a failing provider,
  but a breaker would shed it faster.
* **API key revocation propagates by event** (seconds, not instant). JWTs cannot be revoked
  before expiry (8 h staff / 30 min candidate).
* **Provider callbacks** are authenticated with a URL token, not provider signatures.
* **CSV only** (no XLSX). Phones are stored unencrypted at the column level.
* **Not covered by automated tests:** the UI (checked visually in a headless browser).
* **`DEMO_MODE`** (on in docker-compose for local demos) shows the candidate OTP on screen and lists
  candidates for a picker. It must be off in production: it defeats OTP and reveals who is
  registered.
* **No committed load test.** The DEPLOYMENT.md capacity numbers come from one local measurement
  (PDF render 3.4 ms, 5 KB) plus estimated I/O latencies, not from a full-scale run.
* **A webhook is created only for partners whose check reached the partner service.** If
  verification's outbox loses a record before relay (not expected: it is transactional), that
  partner would miss a notification. There is no periodic re-subscription sweep.
* **Next steps:** circuit breakers, signed provider callbacks,
  esbuild-bundled images, a k6 load test for results day, a UI smoke test with Playwright, and
  KMS-backed column encryption for phone numbers.
