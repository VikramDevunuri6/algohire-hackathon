# AI Usage

## Where AI was used

This project was built with an AI coding agent (Claude, in Claude Code) working from the brief,
under the author's direction:

| Stage | Human | AI |
|---|---|---|
| Requirements and plan | Reviewed the first plan and sent back 20 specific engineering gaps (revocation consistency, cross-channel duplicates, out-of-order events, quorum races, fencing, subscription races, weighted limits, candidate identity, delegation double counting, revision/rule contradiction, …) | Drafted the plan, then revised the architecture to close each gap (docs/ARCHITECTURE.md) |
| Implementation | Approved the stack and constraints; reviewed output | Wrote the services, shared library, tests, compose setup and docs |
| UI | Asked for usability changes (e.g. demo-user dropdown on login) | Wrote the React screens |
| Documentation | Specified the required documents | Wrote them from the implemented code |

AI was **not** trusted for correctness by assertion. Every claim in the docs is tied to a test or
explicitly marked as not implemented.

## How the output was checked

1. **Tests against real infrastructure, never mocks, for anything about correctness.** Locks,
   partial unique indexes, `SKIP LOCKED`, JetStream dedup and redelivery all run against the real
   Postgres, NATS, Redis and S3 containers (docs/TEST_STRATEGY.md).
2. **Mutation testing of the most important concurrency test.** The `FOR UPDATE` on the approval
   stage was removed on purpose. The test then failed with "both officers committed, neither
   advanced", proving the test detects the race it claims to.
3. **Probabilistic tests were repeated.** The notification chaos suite was run 4 times in a row
   before being trusted.
4. **End-to-end failure drills on the real stack.** Containers were stopped and killed while work
   was in flight (`docker compose stop nats`, `kill certificate`, …).
5. **Claims re-checked against reality.** Cross-service traces were confirmed in Jaeger. DB
   isolation, the private bucket and append-only journal were confirmed by hand (SETUP.md §5).
   Capacity numbers were replaced by a measurement when the estimate turned out wrong.
6. **Typecheck and lint on every phase** (`pnpm typecheck`, `pnpm lint`).

## Mistakes the checks caught (AI-generated defects that were fixed)

| Defect | How it was caught |
|---|---|
| Phone regex `^\+?91?[6-9]\d{9}$` rejected every valid 10-digit number starting with 9 (the `9` of `91` was mandatory) | unit test "accepts a valid file" |
| Phone normalization stripped a leading `91` from 10-digit numbers like `9123456789` | code review while fixing the above; regression test added |
| Without a cache invalidation, the projection status endpoint briefly reported the pre-rebuild generation | integration test (rebuild) |
| `pnpm --filter "./services/x..."` silently skipped workspace dependencies (needs `{./services/x}...`), so containers crashed on start | e2e stack start |
| A wrong `extends` path made `tsc` emit a stray `main.js` into the repo | lint |
| A redundant assignment flagged by lint in the webhook sender | lint |
| Test coupling: one test's leftover jobs changed another test's counts, and a database-wide count was used where a scoped one was meant | integration tests failing, then fixed to scope their assertions |
| Deployment estimate assumed 60–100 ms per PDF; measured 3.4 ms, which changed the bottleneck analysis | benchmark before finalizing DEPLOYMENT.md |
| Docs described the projector's NATS input as a durable consumer and the rebuild as table renames; the implementation uses a non-durable nudge and generations | doc/code review; docs corrected |

## Environment issues handled during the build (not code defects)
* Docker Desktop's engine was not running at the start; it was restarted by the user.
* The MinIO image is no longer published on Docker Hub or Quay, so it was replaced by SeaweedFS
  through the standard S3 SDK (ADR-0006).
* typescript-eslint does not support TypeScript 7, so TypeScript was pinned to 5.9.

## Responsibility

The author must be able to explain every line. docs/INTERVIEW_GUIDE.md walks through each
mechanism, why it is correct, and where its proof lives, as preparation for that.
