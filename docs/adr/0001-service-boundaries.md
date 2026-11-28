# ADR-0001: Seven services split by consistency boundary

**Status:** accepted

**Context.** The brief requires independently deployable services that each own their data, and
it scores where the boundaries are drawn. The hardest invariants are "one valid certificate per
candidate and course", "advance a batch exactly once", and "verification keeps working when
everything else fails".

**Decision.** Boundaries follow the invariants. Each invariant lives entirely inside one
database, so it can be enforced by a constraint or a row lock instead of a distributed protocol:
- **certificate** owns every certificate state transition and the journal (N-2, N-4);
- **workflow** owns stages and votes (M-3, N-1);
- **verification** owns only a rebuildable read model, so it depends on nothing that can block it;
- **notification** and **partner** isolate slow, unreliable outside calls;
- **intake** owns untrusted input and rules;
- **identity** owns credentials.

No separate rules service, realtime service or API-gateway logic: they would add deployables
without owning an invariant.

**Consequences.** Cross-service flows are event-driven sagas (submission → approval → issuance
→ delivery / verification / webhooks), so each step must be idempotent. Verification's freshness
depends on the certificate service being reachable (ADR-0004).
