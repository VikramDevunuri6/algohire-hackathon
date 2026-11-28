# Security

Status legend: **Implemented** (with test reference), **Partial**, **Not implemented** (with the
production plan).

| Requirement | Status | How |
|---|---|---|
| Authentication (staff) | Implemented | `POST /api/identity/auth/login`: scrypt password hashes, identical error for unknown user and wrong password (a dummy hash keeps the timing the same), lockout after 5 failures for 15 min. RS256 JWT, 8 h. |
| Token verification | Implemented | Every service verifies the JWT locally with the public key (`packages/shared/src/auth.ts`), including issuer, audience and algorithm. No trust in the network or the gateway. |
| Candidate authentication / secure OTP simulation | Implemented | Phone + date of birth → 6-digit code from `crypto.randomInt`, stored as `HMAC(OTP_SECRET, challengeId:code)`, 5 min TTL, 5 attempts, single use, max 3 challenges per 15 min. The response is the same whether or not the candidate exists (no enumeration). The code is "sent" through the SMS stand-in; it is never logged or returned by the API. |
| Demo shortcuts (`DEMO_MODE`) | Demo only | `DEMO_MODE=true` (docker-compose default, code default false) lists candidates for a sign-in picker and returns the OTP in the response. OTPs are still real, single-use and expiring, but this defeats OTP-by-SMS and reveals who is registered, so it **must be false in production**. The staff login page's demo-user dropdown likewise only fills in the documented demo password. Tested: identity tests assert neither shortcut exists with the flag off. |
| Resource-level authorization | Implemented | Each service checks scope on every read and write. Centre = own centre; officer = own district plus active delegations; candidate = own certificates; out-of-scope resources return **404** (existence is not revealed). Tests: `T-12` in `intake.test.ts`, `N-1` in `workflow.test.ts`, `N-6` in `certificate.test.ts`. |
| Acting at a step that is not yours / as someone else | Implemented | Stage role check, district check, delegation validated *at action time* inside the vote transaction, plus unique constraints on actual and represented actor (`workflow.test.ts`: N-1, T-11, delegation tests). |
| Cross-centre / cross-district isolation | Implemented | See above. SSE hints are filtered by the same scopes (`stream.test.ts`). |
| Database permissions per service | Implemented | Separate database and roles per service; the runtime role has DML only; no cross-database `CONNECT`. The journal is append-only via trigger plus REVOKE (`certificate.test.ts`: "append-only"). |
| Private certificate storage | Implemented | Private S3 bucket (anonymous GET → 403, checked in SETUP.md). PDFs are served only by the certificate service. |
| Expiring authenticated download links | Implemented | `POST /certificates/:id/download-link` (same authorization as viewing) returns an HMAC-signed token valid for 5 min. Forged or expired tokens are rejected (`certificate.test.ts`: N-6). The WhatsApp/SMS message contains no PDF link, only the public verify link and the portal link (A-15). |
| Unpredictable certificate identifiers | Implemented | `SP-YYYY-XXXX-XXXX-XXXX`, 60 random bits (Crockford base32, `crypto.randomInt`). Database ids are random UUIDs. |
| Public verification reveals no private data | Implemented | Status, masked name (`R*** K****`), course, issue date, replacement number. No candidate id, phone, marks or PDF. Partners get `nameMatch` only for a name *they* supplied. |
| API key hashing, rotation, revocation | Implemented | Format `spk_<keyId>_<secret>`. The 256-bit secret is shown once; only SHA-256 is stored (fine for high-entropy secrets, unlike passwords), compared in constant time. Several active keys per partner (rotate = issue new, revoke old). Revocation is propagated to verification as an event, so it takes effect in **seconds, not instantly**: a deliberate trade-off for verification availability. |
| Rate limiting and abuse | Implemented | Weighted token bucket per key (cost = lookups), per-IP bucket for the public endpoint, bulkheads, conservative degraded mode without Redis (ARCHITECTURE §8). |
| Webhook HMAC signatures | Implemented | `X-SkillPass-Signature: t=…,v1=HMAC-SHA256(secret, t.body)`; reference verifier `verifyWebhookSignature` (`partner.test.ts`). Signing secrets are sealed with AES-256-GCM at rest. |
| Webhook replay protection | Implemented | 5-minute timestamp tolerance in the verifier plus a unique `X-SkillPass-Event-Id` for dedup (documented in `docs/api/WEBHOOKS.md`). |
| Webhook SSRF protection | Implemented | https only (allow-listed internal stand-in excepted); literal private, loopback, link-local and CGNAT IPs rejected at registration; DNS resolved and checked again at send time (rebinding); redirects not followed; 5 s timeout (`partner.test.ts`: SSRF). |
| Provider callbacks | Partial | Authenticated by a shared token in the callback URL. Real providers sign callbacks (e.g. Meta `X-Hub-Signature-256`); verifying that is the production change. |
| Spreadsheet upload limits | Implemented | 2 MB (gateway and Express), 2,000 rows, 4 KB per record, CSV only (no XLSX parser), strict per-field validation, all-or-nothing. |
| CSV formula injection | Implemented | Cells starting with `= + - @ \t \r` are rejected (numbers excepted) so a stored value can never execute when exported to a spreadsheet (`csv.test.ts`). |
| Sensitive log redaction | Implemented | pino redaction of phone, OTP/code, password, API keys, secrets, tokens, authorization headers, ID numbers (`packages/shared/src/logger.ts`). Request logs record method, path, status and timing only. |
| Secret management | Partial | All secrets come from environment variables, with dev defaults in `docker-compose.yml` marked `change-me`. The JWT key pair is generated on first start into a volume; the private key is mounted only into identity. Production: AWS Secrets Manager / KMS, rotated (DEPLOYMENT.md). |
| Internal endpoints | Implemented | `/internal/*` is blocked at the gateway (404) **and** requires `X-Internal-Token` (constant-time compare). |
| Bad input / tampered requests | Implemented | zod validation on every body and parameter; JSON body limits; malformed JSON → 400; unknown errors → 500 without internals. |
| Transport security | Not implemented locally | Local stack is http. Production: TLS at the load balancer, mTLS or a service mesh between services (DEPLOYMENT.md). |
| JWT revocation | Not implemented | Short TTLs (staff 8 h, candidate 30 min). The SSE stream closes when its token expires. A denylist or refresh tokens are the next step. |
| Column-level encryption of phone numbers | Not implemented | Phones are needed in clear to send messages; production would use KMS-backed encryption at rest (RDS) and restrict the column to the notification role. |

## Threats considered (summary)

| Threat | Mitigation |
|---|---|
| Employer shown a doctored PDF | QR and number lead to the live registry status; the PDF is not the source of truth. |
| Enumeration of certificates by number | 60-bit random numbers, per-IP limits, masked output. |
| Partner harvesting PII in bulk | No names returned, only match/no-match for names the partner supplies; weighted quotas. |
| Insider approving their own batch twice through delegation | Unique constraints on actual and represented actor. |
| Expired hand-over used to approve | Delegation checked inside the vote transaction against database time. |
| Replay of a webhook | Timestamp tolerance + event id dedup. |
| SSRF via webhook URL | URL rules + resolve-then-check + no redirects. |
| Leaked logs | Redaction by path; no request bodies logged. |
