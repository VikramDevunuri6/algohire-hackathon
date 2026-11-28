# ADR-0005: Cross-channel delivery state machine with reconciliation

**Status:** accepted

**Context.** Per-channel idempotency does not stop WhatsApp-and-SMS duplicates, and an HTTP
timeout does not mean "not sent".

**Decision.** One persistent state machine per certificate. Attempts are recorded before the call
and retried with the same client reference. Ambiguity is resolved only by reconciliation, never by
fallback. SMS is used only after a definitive WhatsApp non-delivery. The provider contract
(dedup by client reference, status query, guaranteed expiry after a TTL) is written down, and the
stand-ins implement it.

**Consequences.** Effectively-once delivery *under that contract*. Without the TTL guarantee from a
real provider, the system degrades to at-least-once with duplicates detected and recorded as
anomalies; we do not claim more.
