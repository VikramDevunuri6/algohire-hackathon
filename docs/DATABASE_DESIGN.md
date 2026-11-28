# Database Design

There is one PostgreSQL **database per service**, each with two roles:

| Role | Used for | Privileges |
|---|---|---|
| `<svc>_owner` | migrations only (Drizzle, at startup, single-flight via advisory lock) | owns the schema |
| `<svc>_app` | runtime | `SELECT, INSERT, UPDATE, DELETE` on its own tables; `CONNECT` to its own database only |

`infra/postgres/init.sh` creates them and revokes `CONNECT` from `PUBLIC`, so `intake_app` *cannot
connect* to the `certificate` database (this is checked in SETUP.md). Locally, one Postgres
container hosts all seven databases. In production each service gets its own instance or
cluster (DEPLOYMENT.md).

Every producing service has `outbox`; every consuming service has `inbox` and `dead_letters`
(`packages/shared/src/messaging/tables.ts`).

Constraints are the final enforcement of the business rules. The code checks first to give good
error messages, but a code bug cannot break an invariant that a constraint holds.

## identity
| Table | Purpose | Key constraints |
|---|---|---|
| `users` | staff accounts (scrypt hash, role, district/centre scope, lockout counters) | `username UNIQUE` |
| `candidate_principals` | replica of candidates who may log in by OTP (phone + DOB) | PK `candidate_id`; version guard |
| `otp_challenges` | OTP attempts: HMAC of code, expiry, attempts, consumed | — |

## intake
| Table | Purpose | Key constraints |
|---|---|---|
| `courses` | course catalogue | `code UNIQUE` |
| `rule_versions` | **immutable** rule documents | `UNIQUE (course_id, version)` |
| `candidates` | stable identity registry | `identity_key UNIQUE` (HMAC of normalized ID; raw ID never stored) |
| `batches` | a centre's batch; mirrors the current revision's status | — |
| `batch_revisions` | DRAFT → SUBMITTED (immutable, pins `rule_version_id`) → RETURNED/APPROVED/REJECTED | PK `(batch_id, revision_no)`; `status_version` guard for workflow snapshots |
| `revision_rows` | candidates and scores per revision | PK `(batch_id, revision_no, candidate_id)`; `UNIQUE (batch_id, revision_no, row_no)` |
| `evaluations` | decision record per candidate per submitted revision, with reasons and rule version | PK `(batch_id, revision_no, candidate_id)` |
| `certified_candidates` | best-effort replica of active certificates (re-enrolment warning) | — |

## workflow
| Table | Purpose | Key constraints |
|---|---|---|
| `revisions`, `revision_candidates` | the submitted revision under review | PK `(batch_id, revision_no)` (idempotent intake of `revision.submitted`) |
| `approval_stages` | one instance per stage per revision; **its row lock serializes all decisions** | `UNIQUE (batch_id, revision_no, stage_type)` |
| `stage_votes` | decision record: actual actor, represented officer, delegation, district, revision, rule version, time | `UNIQUE (stage_id, actual_actor_id)` and `UNIQUE (stage_id, represented_officer_id)`: one person cannot count twice |
| `overrides` | state-office certification of an ineligible candidate | PK `(stage_id, candidate_id)`; reason `NOT NULL` |
| `delegations` | time-boxed hand-over of authority | `CHECK delegator <> delegate`, `CHECK ends_at > starts_at` |
| `officers` | officer directory replica (assignment) | version guard |
| `stage_events` | audit trail of opens, reassignments, escalations, votes | — |

## certificate
| Table | Purpose | Key constraints |
|---|---|---|
| `certificates` | the registry: PENDING / ACTIVE / REVOKED / SUPERSEDED / VOID | `number UNIQUE`; `issuance_key UNIQUE`; **partial `UNIQUE (candidate_id, course_id) WHERE status='ACTIVE'`**; partial `UNIQUE (…) WHERE status='PENDING'`; `CHECK` override has a reason |
| `issuance_jobs` | lease + fencing token per certificate | PK `certificate_id` |
| `issuance_outcomes` | per-candidate result of each approval (issued / skipped and why) | PK `(batch_id, candidate_id)` |
| `certificate_journal` | **append-only, gapless** lifecycle journal | PK `position`; `UNIQUE (certificate_id, version)`; `UNIQUE event_id`; trigger rejects UPDATE/DELETE/TRUNCATE; runtime role has no UPDATE/DELETE grant |
| `journal_head` | single row whose lock serializes appends | — |
| `corrections` | candidate requests and decisions | partial `UNIQUE (certificate_id) WHERE status='PENDING'` |

## notification
| Table | Purpose | Key constraints |
|---|---|---|
| `contacts` | phone per candidate (replica) | version guard |
| `deliveries` | the cross-channel state machine per certificate | `certificate_id UNIQUE`; `version` for optimistic transitions |
| `delivery_attempts` | each provider attempt | `client_ref UNIQUE` (provider idempotency key) |
| `provider_receipts` | raw callbacks | `UNIQUE (channel, client_ref, status)` (duplicate receipts dropped) |
| `delivery_anomalies` | provider contract violations | — |

## verification
| Table | Purpose | Key constraints |
|---|---|---|
| `cert_view` | read model, by generation | PK `(generation, certificate_id)`; `UNIQUE (generation, number)` |
| `checkpoints` | applied position and `fresh_as_of` per generation | PK `generation` |
| `projection_state` | active generation, rebuild state and last result | single row |
| `partner_keys` | replica of API key hashes | version guard |

## partner
| Table | Purpose | Key constraints |
|---|---|---|
| `partners` | portals, webhook URL, AES-GCM sealed signing secret | — |
| `api_keys` | SHA-256 of secret, status, limits | PK `key_id` |
| `cert_state` | latest lifecycle state per certificate (row lock = serialization point) | PK `certificate_id` |
| `subscriptions` | who checked what, at which version | PK `(partner_id, certificate_id)` |
| `webhook_jobs` | persisted deliveries | `UNIQUE (partner_id, event_id)` |

## Concurrency patterns used (and where)

| Pattern | Where | Why |
|---|---|---|
| Row lock (`FOR UPDATE`) on an aggregate row | approval stage, delegation revoke, certificate revoke/replace, correction decide, `journal_head`, `cert_state` | Serializes competing writers so each sees the other's effects |
| `FOR SHARE` | delegation read inside a vote | A concurrent revocation waits, or wins and is seen |
| `FOR UPDATE SKIP LOCKED` + lease | outbox relay, issuance jobs, SLA sweeper, delivery dispatcher, webhook sender | Many workers, no double processing |
| Fencing token | issuance jobs | An expired worker cannot commit |
| Optimistic version (`WHERE version = $v`) | deliveries | Dispatcher vs receipt handler |
| Partial unique indexes | certificates, corrections | Business invariants enforced by the database |
| Advisory lock | migrations, projector leader | Single-flight across replicas |
| Snapshot version guard (`WHERE version < $new`) | all replicas built from events | Out-of-order and duplicate events |
