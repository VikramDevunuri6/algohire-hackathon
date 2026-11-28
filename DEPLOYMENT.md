# Deployment Plan

The production plan for the stated load. Nothing here is deployed. Figures are engineering
estimates, and the assumptions behind them are stated.

## 1. Load and what it means

| Load | Translation |
|---|---|
| 200,000 users, ~20,000 daily active | Mostly candidates (rare logins) and ~5,000 staff. Read-heavy UI, a few writes per second. |
| Results day: ~800 batches approved in 1 hour → 60,000 PDFs + 60,000 messages | ≈ **17 issuances/s and 17 messages/s** sustained for an hour, with bursts when many batches are approved together. |
| Partner API: 50 portals, 2 million lookups/day, bursty | ≈ 23 lookups/s average. Plan for **1,000 lookups/s peaks** (several portals sending 1,000-number batches at once). |
| Public verification | Spikes on results day (employers, candidates sharing links). Plan for 200 requests/s. |

## 2. Architecture

```mermaid
flowchart TB
  subgraph Edge
    CF[CloudFront + WAF<br/>static web app, TLS, IP rate rules]
    ALB[Application Load Balancer]
  end
  CF --> ALB
  subgraph ECS[ECS Fargate - private subnets, 2-3 AZs]
    ID[identity x2]
    IN[intake x2]
    WF[workflow x2]
    CE[certificate API x2]
    CW[certificate workers x2..12]
    NO[notification x2..8]
    VP[verification-public x3..12]
    VPa[verification-partner x2..8]
    PA[partner x2..4]
  end
  ALB --> ID & IN & WF & CE & NO & PA & VP & VPa
  subgraph Data
    RDSC[(RDS Postgres: certificate<br/>Multi-AZ)]
    RDSV[(RDS Postgres: verification<br/>primary + read replicas)]
    RDSS[(RDS Postgres: shared instance<br/>identity, intake, workflow,<br/>notification, partner DBs)]
    REDIS[(ElastiCache Redis<br/>primary + replica)]
    NATS[(NATS JetStream<br/>3-node cluster, R3 streams)]
    S3[(S3: certificates bucket<br/>private, SSE-KMS, versioned)]
  end
  CE & CW --> RDSC
  CW --> S3
  VP & VPa --> RDSV
  VP & VPa --> REDIS
  ID & IN & WF & NO & PA --> RDSS
  ID & IN & WF & CE & CW & NO & VP & VPa & PA <--> NATS
  VP & VPa -. journal catch-up .-> CE
  NO --> WA[WhatsApp BSP]
  NO --> SMSG[SMS gateway DLT]
  PA --> PORTALS[Partner portals]
  OTEL[OTel collector → Tempo/Loki/Prometheus + Grafana, PagerDuty] -.- ECS
```

Event flow is the same as locally (README, docs/ARCHITECTURE.md): outbox → JetStream → inboxes.
The certificate journal API is the durable source for verification.

## 3. Hosting choices and why

| Component | Where | Why |
|---|---|---|
| Region | AWS ap-south-1 (Mumbai), 3 AZs; backups copied to ap-south-2 (Hyderabad) | Data residency for Indian personal data (DPDP Act 2023); latency to users. |
| Services | ECS on Fargate, one service per container, autoscaling | No cluster to operate. Each service deploys independently from its own image (same Dockerfile, `SERVICE` build arg). EKS would only pay off with a platform team. |
| certificate DB | Dedicated RDS PostgreSQL, Multi-AZ, gp3 | The authority and the journal: isolated so no other service's load can slow issuance or revocation. |
| verification DB | Dedicated RDS PostgreSQL + 1–2 read replicas | Read-mostly projection; replicas absorb public and partner reads. The projector writes to the primary. Being rebuildable means a lost database costs a replay, not data. |
| Other services | One RDS instance, **separate databases and roles** per service | Cost. Data ownership is still enforced by credentials, and any service can move to its own instance later without code changes. |
| Broker | NATS JetStream, 3 nodes (EC2 t4g / or Synadia Cloud), replicas = 3, file storage on EBS | Survives one node loss. Small footprint. |
| Cache / rate limits | ElastiCache Redis (primary + replica, Multi-AZ) | Optional for correctness: every caller has a degraded path. |
| Object storage | S3, Block Public Access, SSE-KMS, versioning, lifecycle to Standard-IA after 90 days | Durable, cheap, private. |
| Web app | S3 + CloudFront | Static files; the API stays behind the same domain via ALB origin. |
| Secrets | AWS Secrets Manager (+ KMS) | JWT signing key, OTP/download/callback secrets, webhook encryption key, DB passwords; rotated. |

## 4. Scaling

**Horizontal (stateless, add tasks):** all HTTP services, certificate workers, notification
dispatchers, webhook senders. Correctness under many replicas comes from `SKIP LOCKED` claims,
leases with fencing tokens, version-guarded transitions and inbox dedup. All of these are tested
with concurrent workers.

**Single-leader by design:** the verification projector (advisory lock; failover within ~2 s).
It does simple ordered upserts: thousands per second on one connection, far above 17/s.

**Autoscaling signals** (custom CloudWatch metrics exported by services):
- certificate workers: `issuance_jobs` pending count and age;
- notification: due `deliveries` count;
- partner: due `webhook_jobs`;
- verification: CPU and p95 latency; partner replicas also on 429 rate;
- every service: outbox lag (oldest unpublished row) and JetStream consumer pending.

**What limits throughput at peak (in order):**
1. **Per-job I/O latency in the issuance worker.** Measured locally: rendering costs **3.4 ms and
   5 KB per certificate** (a branded production template with logo and fonts might be 50–100 KB
   and 20–30 ms). The S3 PUT (~20–50 ms) and the commit transaction dominate, at roughly 50–80 ms
   per job. A worker processes its claimed jobs one after another, so that is ~15–20 jobs/s per
   worker. **4 worker tasks clear 60,000 in about 15 minutes.** Workers scale out freely
   (SKIP LOCKED + fencing).
2. **WhatsApp BSP throughput tier.** Typically 80+ messages/s per number; 17/s is well within it.
   Messages beyond the tier queue in `deliveries`, not in memory.
3. **Journal append serialization** (one row lock). Each lifecycle transaction holds it for a few
   ms → hundreds/s possible, versus 17/s needed. Escape hatch: shard by number prefix.
4. **certificate DB write IOPS.** About 6 writes per issuance → ~100 writes/s; trivial for gp3.

**How the backlog is cleared:** approvals only enqueue work (outbox + jobs) and return at once.
Workers drain `issuance_jobs` oldest-first, and notification drains deliveries as certificates
activate. Scaling out drains faster; nothing in the path holds a user request. Results-day runbook:
pre-scale workers to 4 and notification to 4 an hour before publication.

## 5. Failure handling

| Failure | What happens | Recovery |
|---|---|---|
| Service crash | Load balancer drops the unhealthy task; ECS replaces it. In-flight jobs' leases expire and are reclaimed (fencing stops a zombie from committing). Unacked messages are redelivered and deduplicated by the inbox. | Automatic. |
| Broker outage | Every write still succeeds: events wait in outboxes (Postgres). Verification stays fresh through the journal poll. Consumers resume and relays drain when NATS returns (dedup window + inbox absorb republishes). | Automatic. Alert on outbox lag > 1 min. |
| Redis restart | Cache bypassed (straight to Postgres). Rate limiting falls back to a per-replica share of each limit, with bulk capped at 100. | Automatic, stricter than normal until Redis returns. |
| WhatsApp outage | Sends are refused, so attempts fail definitively; after 3 attempts with backoff → SMS. Timeouts are reconciled and never trigger a blind fallback. | Automatic. Alert if the WhatsApp failure rate is > 20 % for 5 min. |
| SMS outage | Deliveries already on SMS retry with capped backoff for 24 h, then EXHAUSTED (state-office queue, manual resend). Candidates can still download from the portal. | Automatic retry + manual resend. Alert on EXHAUSTED > 0. |
| Partner webhook down for a day | Jobs persist and retry with exponential backoff and jitter (cap 1 h) for 72 h, then DEAD with manual redelivery. One partner's failures never block another's (per-job claims). | Automatic within 72 h; dashboard for DEAD. |
| Slow database | Pool limits and timeouts stop pile-ups (5 s connect, 500 ms Redis). Verification answers from the Redis cache where possible; if the projection cannot be read → UNVERIFIABLE with Retry-After (never a wrong VALID). Bulkheads keep partner load from starving the public. | Scale read replicas, or kill the offending query; alert on p95 > 300 ms. |
| Certificate service down | Issuance pauses (jobs wait). Verification serves terminal answers; VALID turns UNVERIFIABLE after 30 s (ADR-0004). | Multi-AZ, 2+ tasks; page immediately. |
| AZ loss | Multi-AZ RDS failover (~60–120 s); NATS R3 keeps quorum; ECS tasks spread across AZs. | Automatic. |
| Verification data loss | Rebuild from the journal (digest-checked), or simply let a fresh database replay from position 0. | Runbook: `POST /internal/projection/rebuild`. |

## 6. Partner API protection

* **Keys.** Issued by the state office; 256-bit secret shown once; SHA-256 stored; rotation by
  overlap (issue new, revoke old); revocation propagates to verification in seconds.
* **Limits.** Per-key weighted token bucket (cost = lookups; default burst 5,000, 50/s ≈
  4.3 M/day), adjustable per partner. Max 1,000 numbers per request. 429 with `Retry-After`.
* **Isolation.** Partner traffic runs on its own verification tasks (`VERIFY_ROLE=partner`) with
  its own connection pool and concurrency bulkhead, so it cannot slow the public page. WAF rate
  rules per IP sit in front of both.
* **Abuse signals.** Alert on: NOT_FOUND ratio > 50 % for a key (enumeration), sustained 429s, a
  key used from new ASNs. Response: lower that key's limits, then revoke.
* **Data minimisation.** The partner API never returns names; it only confirms a name the partner
  already holds.

## 7. Certificate file storage and access control

* S3 bucket `skillpass-certificates-prod`: Block Public Access, SSE-KMS (customer key), versioning,
  object lock (governance, 10 years) to make tampering evident, lifecycle to Standard-IA after 90
  days.
* Only the certificate service's task role has `s3:PutObject`/`GetObject`, on `certificates/*`.
* Downloads: authorized request → 5-minute HMAC link served by the certificate service. At higher
  volume, switch to CloudFront signed URLs with the same 5-minute expiry (no change to the
  authorization model).
* PDFs are not the source of truth: the QR code points to live verification.

## 8. Monitoring and alerting

* **Traces:** OpenTelemetry in every service (HTTP, Express, pg, ioredis). The trace context
  travels inside every event, so one trace shows submission → approval → issuance → message →
  webhook. Exported to an OTel collector → Grafana Tempo (or X-Ray).
* **Logs:** JSON (pino) with trace ids, PII redacted → Loki/CloudWatch.
* **Metrics and SLOs:**

| SLO / signal | Target / alert |
|---|---|
| Verification availability (non-5xx, incl. UNVERIFIABLE counted as failure) | 99.95 % monthly; page on burn rate |
| Verification p95 latency | < 300 ms |
| Projection freshness (`now - fresh_as_of`) | page if > 20 s (before Δ = 30 s causes UNVERIFIABLE) |
| Revocation-to-invalid time | p99 < 5 s |
| Outbox lag per service | warn > 30 s, page > 2 min |
| JetStream consumer pending / redeliveries / dead letters | page on any dead letter |
| Issuance backlog age | warn > 15 min on results day |
| Deliveries EXHAUSTED, anomalies | page on any anomaly (provider contract breach) |
| Webhook jobs DEAD | warn per partner |
| SLA escalations | daily report to the state office |

## 9. Rough monthly cost (USD, on-demand, ap-south-1)

| Item | Size | ≈ $/month |
|---|---|---|
| ECS Fargate | ~16 tasks average (0.5–1 vCPU, 1–2 GB), more on results days | 450 |
| RDS certificate | db.m6g.large Multi-AZ, 200 GB gp3 | 380 |
| RDS verification | db.m6g.large + 1 read replica | 330 |
| RDS shared | db.t4g.large Multi-AZ, 5 databases | 230 |
| ElastiCache Redis | cache.t4g.medium ×2 | 100 |
| NATS JetStream | 3× t4g.medium + EBS | 110 |
| S3 + KMS | ~150 K certificates/year × ≤ 100 KB, requests | 10 |
| ALB, CloudFront, WAF, NAT gateway | | 180 |
| Observability (Grafana Cloud / CloudWatch) | traces sampled at 20 %, 30-day logs | 200 |
| Secrets Manager, backups, data transfer | | 60 |
| **Infrastructure total** | | **≈ 2,050** |
| WhatsApp utility messages | ~150 K/year (~12.5 K/month) at ≈ $0.0014 | ≈ 20 |
| SMS fallback (DLT) | assume 10 % fall back | < 5 |

**Trade-offs behind it:**
* We pay for dedicated databases only where isolation protects an invariant or the hot path
  (certificate, verification). Everything else shares an instance, with separate databases.
* Fargate over EC2: higher unit price, no node management. Savings Plans would cut compute about 30 %.
* Multi-AZ everywhere a single failure would stop issuance or verification. NATS on EC2 rather
  than managed, because it is small and simple (Synadia Cloud is the managed alternative, at
  roughly the same price).
* Not included: a second-region warm standby (≈ +60 %). The verification read model is cheap to
  replicate, so a verification-only standby in Hyderabad is the first upgrade if required.
