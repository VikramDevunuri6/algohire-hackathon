# Requirements Traceability

Every requirement from the brief and the review, where it is implemented, and the automated test
that proves it. **Status reflects the final run on 2026-11-28, on an isolated fresh clone**: 99 passed, 2 skipped, 0 failed
(13 unit, 76 integration, 10 end-to-end). The 2 skipped are the opt-in full-length tests
(`E2E_LONG=1`), which passed in their own runs: the 10-minute workflow outage and the 1-hour partner
downtime. Observed figures are in PROGRESS.md. Abbreviations: `cert` =
`services/certificate/test/integration/certificate.test.ts`, `wf` =
`services/workflow/test/integration/workflow.test.ts`, `ver` =
`services/verification/test/integration/verification.test.ts`, `notif` =
`services/notification/test/integration/notification.test.ts`, `ptn` =
`services/partner/test/integration/partner.test.ts`, `intake` =
`services/intake/test/integration/intake.test.ts`, `msg` =
`packages/shared/test/integration/messaging.test.ts`, `e2e-slice` / `e2e-fail` = `tests/e2e/*.test.ts`.

## Moments that must work

| ID | Moment | Implementation | Tests | Status |
|---|---|---|---|---|
| M-1 | Bad rows → exact errors, nothing half-saved | `intake/src/csv.ts` (validate whole file), `intake.ts uploadCandidates` (one transaction) | intake "M-1"; `csv.test.ts` | Verified |
| M-2 | Pass mark raised; old decisions keep their rule; versions shown | immutable `rule_versions`; revision pins version on submit; `evaluations.rule_version_id`; votes record rule version | intake "M-2 + A-1", "A-1"; wf "N-7" | Verified |
| M-3 | Two officers approve at once → one advance | stage row `FOR UPDATE` + vote + count + outbox in one transaction | wf "M-3 / T-4" (20 rounds), "M-3: three concurrent"; e2e-slice concurrent approvals | Verified (mutation-tested: without the lock the test fails) |
| M-4 | 75 approved → exactly one certificate each, WhatsApp or SMS, unreliable providers | issuance per candidate + notification state machine | cert "M-4 / N-3"; notif "M-4" ×2, "chaos"; e2e-fail "M-4 + M-5" | Verified |
| M-5 | Worker crashes halfway → no gaps, no duplicates | leases + fencing + deterministic PDF + single-transaction commit | cert "M-5" ×2, "T-5"; e2e-fail "M-4 + M-5 (deterministic)" (real container kill; at kill 10 ACTIVE / 65 PENDING / 10 leased; after restart 75/75/75 and 75 messages) | Verified |
| M-6 | Approvals down 10 min → verification correct, nothing lost | verification has no dependency on workflow; outbox keeps approvals | e2e-slice "M-6" (workflow stopped); ver "M-6 / T-1"; e2e-fail "T-1"; **e2e long `workflow-outage.long`: workflow killed 10.2 min, 40/40 public+partner checks correct, pre-outage approval (event still in outbox) survived** | Verified at full length |
| M-7 | Cancelled → invalid a minute later; every checking partner notified even if offline 1 h | revoke → journal → projector (fast path) and partner subscriptions → persistent webhook jobs (72 h) | ver "M-7"; ptn "M-7", "T-8" ×4; e2e-slice revoke; e2e-fail "M-7"; **e2e long `partner-downtime.long`: portal offline 60.9 min (real time), 64 attempts, signed webhook delivered once** | Verified at full length |
| M-8 | Correction → new valid, old shows replaced pointing to new, history kept | PENDING replacement; atomic supersede + activate; corrections record | cert "M-8", "T-9"; ver "M-8" | Verified |
| M-9 | Officer on leave → work moves or senior is told | SLA sweeper: delegate → colleague → escalate; `/stuck` | wf "M-9" ×2 | Verified |
| M-10 | 1,000 numbers per request; over-limit slowed; others unaffected | bulk endpoint, weighted bucket, per-key isolation, bulkheads, separate replicas | ver "M-10"; ver "T-10" ×2 | Verified |
| M-11 | Verification data lost → rebuilt, same answers | journal replay from 0; digest-checked rebuild during live writes | ver "M-11 / T-13", "M-11: data lost" | Verified |

## Things that must never happen

| ID | Rule | Enforcement | Tests | Status |
|---|---|---|---|---|
| N-1 | Acting at another's step / as someone else / via ended hand-over | stage role + district checks; delegation validated in-transaction; unique actual/represented actor | wf "N-1", "delegation" ×2, "T-11" | Verified |
| N-2 | Two valid certificates for one candidate and course / shared number | partial unique index on ACTIVE (+ PENDING); `number UNIQUE`; identity registry | cert "N-2" (incl. direct SQL attempt), "T-9"; intake "A-7" | Verified |
| N-3 | Ineligible candidate certified without recorded override and reason | eligibility re-checked at issuance; override needs actor and reason (DB CHECK) | cert "M-4 / N-3", "N-3"; wf "F-6" | Verified |
| N-4 | Cancelled/replaced shown as genuine anywhere | terminal-first freshness rule; gap-free ordered projection; only terminal rows cached; terminal guards; opt-in `consistency=strong` | ver "M-7", "T-7", "T-14", "N-4 window", "stale ACTIVE cache entry", "strong mode", "cache compare-and-set"; ptn "delayed activation" | **Strong mode: verified. Default mode: open gap, bounded.** Stale VALID possible for the projection lag (measured 5–15 ms; at most Δ = 30 s), see ARCHITECTURE §4.3 |
| N-5 | Event lost or acted on twice because of a restart | outbox + JetStream dedup + inbox; leases | msg "T-2", "T-3", dedup beyond window; cert duplicate approval; wf redelivered submission; notif duplicates | Verified |
| N-6 | Stranger obtains someone else's certificate or PII, incl. via API | scoped reads (404), signed expiring downloads, private bucket, masked public output, nameMatch only | cert "N-6"; ver "F-16 / N-6", "M-10" (nameMatch); intake "T-12"; stream test | Verified |
| N-7 | Decision not traceable to who, when, which rule | votes, overrides, evaluations, journal actor, stage events | wf "N-7", "delegation across districts"; intake "M-2" | Verified |

## Additional engineering scenarios (review)

| ID | Scenario | Tests | Status |
|---|---|---|---|
| T-1 | Broker outage during approval | e2e-fail "T-1"; ver "M-6 / T-1" | Verified |
| T-2 | Duplicate outbox publication | msg "T-2" | Verified |
| T-3 | Consumer crash after commit, before ack | msg "T-3" | Verified |
| T-4 | Concurrent quorum calculation | wf "M-3 / T-4" | Verified |
| T-5 | Expired worker lease | cert "T-5" | Verified |
| T-6 | Cross-channel notification duplication | notif "T-6" ×2, "chaos" | Verified |
| T-7 | Stale verification projection | ver "T-7" | Verified |
| T-8 | Revocation during partner verification | ptn "T-8" ×4 | Verified |
| T-9 | Concurrent certificate replacements | cert "T-9", revoke-during-replacement | Verified |
| T-10 | Redis restart with multiple instances | ver "T-10" ×2; e2e-fail "T-10" | Verified |
| T-11 | Expired delegation (and app/DB clock skew) | wf "T-11", "clock skew" | Verified |
| T-12 | Unauthorized resource access | intake "T-12"; wf "N-1"; cert "N-6"; stream test; ptn API keys | Verified |
| T-13 | Rebuild during live event processing | ver "M-11 / T-13" | Verified |
| T-14 | Out-of-order / missing / delayed / duplicate events | ver "T-14"; intake "T-14"; ptn "delayed activation"; notif out-of-order | Verified |

## Functional requirements

| ID | Requirement | Where | Tests |
|---|---|---|---|
| F-1..F-3 | Batches, upload, eligibility with reasons, submit, status, resubmit | intake | intake suite; e2e-slice |
| F-4, F-5 | Queues, decisions with reasons, quorum | workflow | wf suite |
| F-6 | Quality review for large batches | workflow | wf "F-6" |
| F-7 | Final approval with overrides | workflow + certificate | wf "F-6"; cert "N-3" |
| F-8 | Delegation | workflow | wf delegation tests |
| F-9 | Rules without code changes, versioned | intake | intake "M-2" |
| F-10 | Stuck items | `/stuck` in workflow, certificate, notification; DEAD webhooks in partner | wf "M-9"; ptn DEAD |
| F-11 | Certificates with PDF + QR | certificate worker | cert suite |
| F-12 | WhatsApp → SMS | notification | notif suite |
| F-13 | Candidate OTP, download, correction request | identity, certificate | identity OTP tests (single use, no enumeration, DEMO_MODE on/off); cert "N-6", "M-8" |
| F-14 | Correction decisions | certificate | cert "M-8" |
| F-15 | Cancel | certificate | cert, ver, e2e |
| F-16 | Public verify, QR | verification + web `/verify/:number` | ver "F-16" |
| F-17 | Partner bulk API | verification | ver "M-10" |
| F-18 | Signed webhooks | partner | ptn suite |
| F-19 | Live updates | workflow `/stream`, web `live.ts` | stream test (server side); UI not automated |

## Mandatory technical expectations

| Expectation | Evidence |
|---|---|
| Separate services owning data | 7 services, 7 databases, per-service roles (`infra/postgres/init.sh`) |
| Event-driven; slow work never blocks the user; duplicates, late and out-of-order handled | outbox/inbox; T-2/T-3/T-14; e2e-fail T-1 |
| Resilient; verification keeps working | e2e-slice M-6; ver T-7, M-6/T-1; e2e-fail T-10 |
| Rebuildable | ver M-11 ×2 |
| Configurable, versioned rules | intake M-2 |
| Scalable, correct under restart | SKIP LOCKED / leases / advisory leader; M-5; concurrent sweepers |
| Containerised, single command | `docker compose up --build` (SETUP.md) |
| Tested incl. failures | this document |
| Secure | docs/SECURITY.md |
| Observable | OpenTelemetry → Jaeger (http, express, pg, ioredis auto-instrumented; trace context carried in every event and continued by consumers), structured logs with trace ids, per-entity history endpoints |
