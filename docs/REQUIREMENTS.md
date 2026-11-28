# Requirements Note

This note turns the programme office's brief into testable requirements. The IDs (`F-*`, `M-*`,
`N-*`, `T-*`) are used throughout the code, the tests and `REQUIREMENTS_TRACEABILITY.md`.
Interpretations of unclear points are listed in `ASSUMPTIONS.md`.

## Actors

| Actor | Authenticates with | Scope |
|---|---|---|
| Training centre user | password → JWT (`role=CENTRE`, `centreId`, `districtId`) | own centre's batches only |
| District officer | password → JWT (`role=DISTRICT_OFFICER`, `districtId`) | batches from centres in own district, plus delegated queues |
| Quality team member | password → JWT (`role=QUALITY`) | large batches in QUALITY_REVIEW |
| State office | password → JWT (`role=STATE`) | everything; rules, final approval, cancellations, corrections, ops |
| Candidate | phone OTP → JWT (`role=CANDIDATE`, `candidateId`) | own certificates and corrections only |
| Public / employer | none | single verification, minimal public fields |
| Partner portal | API key (`X-API-Key`) | bulk verification, own webhook config |

## Functional requirements

| ID | Requirement | Acceptance criterion |
|---|---|---|
| F-1 | A centre creates a batch for a course and uploads candidates (CSV) | Valid file creates draft rows; an invalid file returns per-row, per-field errors and stores nothing |
| F-2 | Eligibility is computed from the course's rule version and shown with reasons | Each candidate shows QUALIFIED/NOT_QUALIFIED with per-criterion reasons and the rule version |
| F-3 | A centre submits a revision, sees its status live, and fixes and resubmits when sent back | Status visible via REST and SSE; a resubmission creates revision n+1 |
| F-4 | Officers see their queue (own district + active delegations) and approve, reject or send back with a reason | Actions are recorded with actor, represented officer, delegation, revision and rule version |
| F-5 | The district stage needs a quorum of distinct officers (default 2) | Batch advances exactly once when the quorum is reached |
| F-6 | Batches ≥ `QUALITY_THRESHOLD` (default 50) go to the quality team before the state office | Routing is visible in the workflow history |
| F-7 | The state office gives the final approval and may override an ineligible candidate with a reason | The override is recorded with actor and reason; no override means no certificate for an ineligible candidate |
| F-8 | An officer delegates their queue for a time window; the delegation can be revoked | The delegate can act only within the window; actions record both identities |
| F-9 | The state office creates new rule versions without code changes | A new version takes effect for revisions submitted after it; older revisions keep theirs |
| F-10 | The state office sees stuck items (overdue stages, exhausted deliveries, dead webhooks, dead letters) | Ops dashboard endpoint lists them |
| F-11 | Approval issues one certificate per qualifying candidate (PDF + QR) | See M-4, M-5 |
| F-12 | Candidates receive their certificate via WhatsApp, falling back to SMS | See M-4 and ARCHITECTURE §9 |
| F-13 | Candidates log in with OTP, view and download their certificate, and request a name correction | Download links are authenticated and expire |
| F-14 | The state office approves or rejects corrections; approval replaces the certificate | See M-8 |
| F-15 | The state office cancels (revokes) a certificate with a reason | See M-7 |
| F-16 | Anyone verifies by number or QR without logging in | Returns status, masked name, course and issue date only |
| F-17 | Partners verify up to 1,000 numbers per request with an API key, rate limited by lookups | See M-10 |
| F-18 | Partners receive signed webhooks when a certificate they checked is revoked or replaced | See M-7 and ARCHITECTURE §10 |
| F-19 | Live updates without refresh | SSE hints and refetch (ARCHITECTURE §11) |

## Moments that must work (M) — from the brief

M-1 bad rows → exact errors, nothing half-saved · M-2 rule change → versioned, past decisions keep their version ·
M-3 concurrent approvals → advance once · M-4 75 candidates → exactly one certificate each, delivered via WA or SMS ·
M-5 worker crash mid-batch → no gaps or duplicates · M-6 approvals service down → verification correct, nothing lost ·
M-7 revoke → employer sees invalid within a minute, every checking partner notified even if offline 1 h ·
M-8 correction → new valid, old shows replaced and points to the new one, history kept ·
M-9 officer on leave → work moves or a senior is alerted automatically ·
M-10 1,000-number bulk → per-item answers, weighted limit, no impact on others ·
M-11 verification data lost → rebuilt from the journal with identical answers.

## Never (N) — from the brief

N-1 acting at someone else's step or as someone else (including an ended hand-over) ·
N-2 two valid certificates for the same candidate and course, or a shared number ·
N-3 a certificate for an ineligible candidate without a recorded override and reason ·
N-4 a revoked or replaced certificate shown as genuine anywhere ·
N-5 an event lost or acted on twice because of a restart ·
N-6 a stranger obtaining someone else's certificate or personal data (including via the API) ·
N-7 an untraceable decision (who, when, which rule).

## Additional engineering scenarios (T) — from the review

T-1 broker outage during approval · T-2 duplicate outbox publication · T-3 consumer crash after commit, before ack ·
T-4 concurrent quorum calculation · T-5 expired worker lease (fencing) · T-6 cross-channel notification duplication ·
T-7 stale verification projection → UNVERIFIABLE · T-8 revocation during partner verification ·
T-9 concurrent certificate replacements · T-10 Redis restart with multiple instances ·
T-11 expired delegation · T-12 unauthorized resource access · T-13 rebuild during live event processing ·
T-14 out-of-order / missing / delayed events.

## Non-functional

| ID | Requirement | Where |
|---|---|---|
| NF-1 | Services independently deployable, each owns its data, separate DB credentials | compose, `infra/postgres/init.sql` |
| NF-2 | Event-driven, idempotent, order-tolerant consumers | ARCHITECTURE §2–3 |
| NF-3 | Verification keeps working when others fail | ARCHITECTURE §4.5 |
| NF-4 | Rebuildable from a record of what happened | ARCHITECTURE §4.7 |
| NF-5 | Rules in data, versioned | ARCHITECTURE §13 |
| NF-6 | Horizontal scale; correct under restart at any moment | SKIP LOCKED, leases, advisory-lock leader |
| NF-7 | One-command local start | `docker compose up --build` |
| NF-8 | Traceable end to end | OpenTelemetry + Jaeger, timelines |
| NF-9 | Secure | `docs/SECURITY.md` |
