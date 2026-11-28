# ADR-0004: Freshness-gated verification answers (bounded staleness, terminal-first)

**Status:** accepted

**Context.** "A cancelled certificate must never show as genuine" conflicts with "verification
must keep working when everything else fails". During a partition you cannot have both
(CAP-style).

**Decision.** Negative terminal answers (REVOKED, SUPERSEDED) are always served, because they can
never become wrong. Positive answers (VALID) and NOT_FOUND are served only if the projection was
confirmed caught up with the journal head within Δ (30 s). Otherwise the answer is
`UNVERIFIABLE` with a retry hint. The guarantee: no VALID for a certificate revoked more than
Δ (30 s) before the response (the cache no longer holds ACTIVE rows). Typically it is under 1 s via the NATS nudge.

**Update (2026-11-28).** Measured stale-VALID window after a revocation: 5–15 ms (median 8 ms)
on the compose stack; 8 of 10 samples saw 1–2 stale VALID answers in it. Two changes:
- ACTIVE rows are no longer cached, which removed a second window of up to 10 s after a failed
  cache write;
- an opt-in `consistency=strong` mode confirms positive answers with the registry.

The default mode's millisecond window remains, documented as an open gap (README §8).

**Consequences.** Approval, broker, Redis, notification and partner outages do not affect
verification at all. A certificate-service outage longer than 30 s turns positive answers into
"try again". We consider that correct behaviour for a trust service, and it is stated openly to
partners.
