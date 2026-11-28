# Progress

Each phase ran: plan → implement → typecheck → lint → test → simulate failure → review → fix →
retest → document → commit. "Verified" means the listed tests were run and passed. No test was
disabled to make a build pass.

| Phase | Scope | Status | Evidence |
|---|---|---|---|
| 0 | Requirements, architecture, events, consistency mechanisms | Done | docs/REQUIREMENTS.md, ASSUMPTIONS.md, ARCHITECTURE.md, EVENTS.md |
| 1 | Monorepo, compose, per-service DB roles, JetStream, outbox/inbox, auth, observability | Verified | messaging tests (4); DB isolation checked; traces confirmed in Jaeger |
| 2 | Rules, versioning, CSV import, eligibility, revisions | Verified | 13 unit + 7 intake integration tests |
| 3 | Approval state machine, quorum, delegation, SLA | Verified | 12 workflow tests (quorum mutation-tested) |
| 4 | Issuance, fenced workers, PDFs/QR, journal, verification, replay | Verified | 15 certificate + 12 verification tests |
| — | Vertical slice on the real stack | Verified | e2e slice (6) |
| 5 | Notification state machine, fallback, chaos | Verified | 8 notification tests, 4 consecutive runs |
| 6 | Corrections, revocation, partner API, signed webhooks | Verified | partner tests (10) + certificate M-8/T-9 |
| 7 | Delegation, SLA escalation, SSE | Verified | workflow M-9, T-11; stream tests (2) |
| 8 | Role-based web UI | Built; visually checked | role dashboards, landing page, readable batch refs (B-0001), PDF download; screenshots reviewed in headless Chrome; no automated UI tests |
| 9 | Failure, security and concurrency hardening | Verified | e2e failures (4): NATS stop, certificate kill mid-75, Redis restart, offline partner |
| 10 | Docs, deployment plan, demo data, fresh-clone check | Done | see the verification log below |

## Verification log

All runs below are on 2026-11-28. Final runs used an isolated fresh clone (`git clone` into an empty
directory, project `skillpass-verify`, new empty volumes, separate ports) so the demo stack was untouched.

| Check | Result |
|---|---|
| Fresh clone at `f691cbe`: `docker compose up --build -d` → demo seed | exited 0 |
| `pnpm typecheck`, `pnpm lint` (now including e2e tests) | 0 errors, 0 errors |
| `pnpm test` (unit + integration + e2e) | **15 files: 13 passed, 2 skipped; 101 tests: 99 passed, 2 skipped, 0 failed** (13 unit, 76 integration, 10 e2e; the 2 skipped are the opt-in long tests below) |
| M-5 deterministic crash (e2e, real `docker compose kill`) | at kill: **10 ACTIVE, 65 PENDING, 10 leased in flight**; nothing changed while dead; after restart 75 unique certificates, 75 ISSUED outcomes, 75 DONE jobs, 75 journal activations, 75 messages delivered (one per phone, none in flight); passed on 2 consecutive runs |
| M-6 long: workflow killed for 10 minutes (`E2E_LONG=1`) | **10.2 minutes, 40/40 rounds of public + partner checks correct**; the approval accepted just before the kill had its `batch.approved` still unpublished in the outbox, and its 3 certificates were issued after restart |
| M-7 long: partner portal offline 1 hour, real wall clock (no controlled clock) | portal down **60.9 minutes; 64 delivery attempts**; delivered once, signature verified |
| N-4 stale-VALID window (10 revocations, compose stack) | revoke → REVOKED in **5–15 ms (median 8)**; 8 of 10 samples saw 1–2 stale VALID answers inside that window. Documented open gap; `?consistency=strong` closes it (tested) |
| Intermittent workflow failure (3 tests, once, full run) | root cause: delegation start used the app clock vs DB-clock checks. Fixed; regression test sets the app clock 60 s ahead (403 before fix, 200 after) |
| Video rehearsal (`docs/VIDEO_SCRIPT.md`) on the isolated stack | approve ×3 → 4 certificates active in 0.5 s → VALID; workflow stopped → queue 502, verify still VALID; workflow restored in 2.5 s |
| Earlier: fresh clone → demo seed → `pnpm test` (before today's later changes) | 93/93 passed |

## Open items
See README §8 (known limitations and next steps).
