# ADR-0003: Gapless, commit-ordered certificate journal via a single-row lock

**Status:** accepted

**Context.** Verification must apply lifecycle changes in exactly the order they committed and
detect anything missing. Postgres sequences are allocated at insert time and can commit out of
order, leaving temporary or permanent holes, so a follower cannot tell "late" from "never".

**Decision.** Appending takes `UPDATE journal_head SET position = position + 1 RETURNING position`
inside the state-change transaction. The row lock serializes appenders until commit, so positions
become visible in order, and a rollback releases its number. Followers apply only `checkpoint + 1`.

**Consequences.** One global serialization point for lifecycle changes. At the target peak (60,000
activations per hour ≈ 17/s) the lock is held for a few milliseconds per transaction, far from
saturation. If it ever became a bottleneck: shard the journal by certificate-number prefix, with
one head and one checkpoint per shard (DEPLOYMENT.md).
