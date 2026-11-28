# SkillPass API documentation

| Document | Contents |
|---|---|
| [openapi.yaml](openapi.yaml) | OpenAPI 3.1 for every endpoint, through the gateway at `http://localhost:8080`. It covers roles, request and response examples, error codes, rate limits, the webhook, and the internal service-to-service endpoints. |
| [WEBHOOKS.md](WEBHOOKS.md) | Partner webhooks: when they are sent, the payload, signature verification (Node.js and Python), replay protection and retries. |
| [../EVENTS.md](../EVENTS.md) | Catalogue of the events services exchange over NATS JetStream. |

## Authentication

| Who | How |
|---|---|
| Staff (centre, district officer, quality, state) | `POST /api/identity/auth/login {username, password}` returns a JWT (RS256, 8 h). Send it as `Authorization: Bearer <token>`. |
| Candidates | `POST /api/identity/auth/candidate/otp {phone, dateOfBirth}` sends a 6-digit code by SMS. Then `POST /api/identity/auth/candidate/verify {challengeId, code}` returns a JWT (30 min). |
| Partner portals | `X-API-Key: spk_<keyId>_<secret>`, issued by the state office (`POST /api/partners/{id}/keys`). Only a hash of the key is stored. To rotate, issue a new key, then revoke the old one. |
| Public / employers | No authentication: `GET /api/verify/{number}`. This is also the target of the QR code: `/verify/{number}`. |

Every service verifies the token itself with the identity service's public key. Authorization is by
role and scope:

- A centre sees only its own batches.
- An officer sees only their own district, plus queues delegated to them.
- A candidate sees only their own certificates.

A resource outside your scope returns `404`, so its existence is never confirmed.

## Conventions

- Errors always use `{"error": {"code", "message", "details"}}`. For example, a CSV upload with bad
  rows returns `422 INVALID_ROWS` with `details.errors: [{row, field, message}]`, and nothing is
  saved.
- Ids are UUIDs. Certificate numbers look like `SP-2026-XXXX-XXXX-XXXX` (60 random bits, so they
  cannot be guessed).
- Timestamps are ISO 8601 UTC.
- There is no pagination; lists are bounded (about 500 rows).
- Request bodies are capped at 256 KB (2 MB for CSV uploads).

## Rate limits

| Surface | Limit | When exceeded |
|---|---|---|
| Partner verify | Token bucket per API key, charged per certificate looked up. Default burst 5,000, refill 50/s. At most 1,000 certificates per request. | `429 RATE_LIMITED` with `Retry-After` |
| Partner verify while Redis is down | Each replica enforces its share of the limit; at most 100 certificates per request | `429 DEGRADED_LIMIT` |
| Public verify | Token bucket per IP, burst 30, refill 1/s | `429 RATE_LIMITED` |
| Verification concurrency (bulkhead) | 32 public and 8 partner requests in flight per replica | `503 BUSY`, `Retry-After: 1` |

## Verification answers

| Status | Meaning |
|---|---|
| `VALID` | Genuine and current. Only reported when the data was confirmed up to date within 30 s. |
| `REVOKED` | Cancelled. |
| `SUPERSEDED` | Replaced. `replacedBy` gives the new number. |
| `NOT_FOUND` | No such certificate. Only reported when the data is up to date. |
| `UNVERIFIABLE` | Freshness cannot be established right now (the certificate authority is unreachable). Retry after `retryAfterSeconds`. SkillPass never says `VALID` when it cannot be sure. |
| `INVALID_FORMAT` | Not a certificate number. |
