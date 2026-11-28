# ADR-0004: Freshness-gated verification answers (bounded staleness, terminal-first)

**Status:** accepted

**Context.** "A cancelled certificate must never show as genuine" conflicts with "verification
must keep working when everything else fails". During a partition you cannot have both
(CAP-style).

**Decision.** Negative terminal answers (REVOKED, SUPERSEDED) are always served, because they can
never become wrong. Positive answers (VALID) and NOT_FOUND are served only if the projection was
confirmed caught up with the journal head within Δ (30 s). Otherwise the answer is
`UNVERIFIABLE` with a retry hint. The guarantee: no VALID for a certificate revoked more than
Δ + cache TTL (40 s) before the response. Typically it is under 1 s via the NATS nudge.

**Consequences.** Approval, broker, Redis, notification and partner outages do not affect
verification at all. A certificate-service outage longer than 30 s turns positive answers into
"try again". We consider that correct behaviour for a trust service, and it is stated openly to
partners.
