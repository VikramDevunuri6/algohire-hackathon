# Local Setup

From a fresh clone to a running system with demo data, passing tests, and services you can stop
to watch the rest cope.

## 1. Prerequisites

| Tool | Version | Notes |
|---|---|---|
| Docker with Compose v2 | Docker 24+ | Give Docker at least 4 CPUs / 6 GB RAM |
| Node.js | 22.x | Only needed to run the tests |
| pnpm | 10.x | `corepack enable` provides it (the repo pins `pnpm@10.34.9`) |

Free ports: 8080 (web + API gateway), 4000 (provider stand-ins), 5432, 4222, 8222, 6379, 8333,
16686, 4318.

## 2. Start everything (one command)

```bash
git clone <repo-url> skillpass && cd skillpass
docker compose up --build -d
```

The first build takes a few minutes. Startup order is handled by health checks. A one-shot
`demo-seed` container then creates demo data through the public APIs. Watch it finish:

```bash
docker compose logs -f demo-seed      # ends with "=== SkillPass demo data ready ===", the demo partner API key, etc.
docker compose ps                     # every service "healthy"; demo-seed "Exited (0)"
```

| URL | What |
|---|---|
| http://localhost:8080 | Web app (all roles) and API gateway (`/api/...`) |
| http://localhost:8080/verify/<number> | Public verification page (what the QR code opens) |
| http://localhost:16686 | Jaeger: traces across services (pick a service, e.g. `intake`, then a `POST` trace) |
| http://localhost:4000/_inbox?to=%2B919900000001 | The demo candidate's "phone" (WhatsApp/SMS stand-ins) |
| http://localhost:4000/_messages | Everything the providers accepted and every callback they sent |
| http://localhost:8222 | NATS monitoring |

### Demo accounts (password `skillpass-demo`)

| Username | Role | Scope |
|---|---|---|
| `state` | State office | everything |
| `quality` | Quality team | large batches |
| `officer1`, `officer2`, `officer3` | District officers | district-1 (quorum is 2) |
| `officer4` | District officer | district-2 (alone, so its batches escalate) |
| `centre-a` | Training centre | Sunrise Skills Centre, district-1 |
| `centre-b` | Training centre | Lakeview Training Institute, district-2 |

Candidate login (*Candidate sign in* tab): phone `+919900000001`, date of birth `15/01/2000` (the
date box shows day/month/year). With `DEMO_MODE=true` (default in compose) a **Demo: pick a
candidate** dropdown fills these in, and the code is shown on screen after *Send code*. Otherwise
the OTP arrives in the SMS stand-in: open http://localhost:4000/_inbox?to=%2B919900000001.

### What the demo data contains
* ELEC-101 with two rule versions (theory pass mark raised 40 → 45), and SOLAR-201.
* An approved Electrician batch: 7 certificates issued and delivered (one via a recorded
  state-office override), one candidate not certified.
* A Solar batch waiting at district review: log in as `officer1` and `officer2` to approve it.
* A district-2 batch that cannot reach quorum: the SLA sweeper reassigns it and then escalates
  it to the state office (demo SLA is 10 minutes; see *Stuck* as `state`).
* A partner, "Demo Job Portal", with an API key (printed by `demo-seed`) and a webhook endpoint on
  the stand-in.

### Sample CSV for a new batch
```csv
id_type,id_number,name,phone,date_of_birth,attendance_pct,theory,practical
ENROLMENT,EN100001,Asha Kumar,9876543210,2001-04-10,90,72,81
ENROLMENT,EN100002,Ravi Rao,9876543211,2000-02-02,60,72,81
ENROLMENT,EN100003,Meena Das,12345,2001-13-40,90,72,81
```
The third row is invalid on purpose: the upload is refused with a per-row/field error list and
nothing is saved. Delete it and upload again.

## 3. Run the tests

```bash
pnpm install
pnpm test:unit            # no infrastructure needed
pnpm test:integration     # needs postgres, nats, redis, s3 (already up; or: pnpm infra:up)
pnpm test:e2e             # needs the full stack; stops/kills/restarts containers on purpose
pnpm typecheck && pnpm lint
```

Integration tests create a fresh database per test file and their own NATS namespace, so they do
not touch the demo data. E2E tests create their own courses and batches. They do stop `nats`,
`redis`, `workflow` and kill `certificate`, and start them again afterwards.

> macOS: if `docker` is not on your PATH (recent Docker Desktop versions), the e2e helpers fall
> back to `/Applications/Docker.app/Contents/Resources/bin/docker`. Override with `DOCKER_BIN=...`.

### Run the failure tests on an isolated stack (keeps your demo stack untouched)

Failure tests stop and kill containers. To run them without touching a running demo stack, start a
second copy from a fresh clone with its own project name (so it gets new, empty volumes) and its
own host ports:

```bash
git clone <repo-url> skillpass-verify && cd skillpass-verify
export COMPOSE_PROJECT_NAME=skillpass-verify \
  GATEWAY_PORT=18080 PROVIDERS_PORT=14000 PG_PORT=15432 NATS_PORT=14222 NATS_MONITOR_PORT=18222 \
  REDIS_PORT=16379 S3_PORT=18333 JAEGER_PORT=26686 OTLP_PORT=14318 PUBLIC_BASE_URL=http://localhost:18080
export E2E_GATEWAY=http://localhost:18080 E2E_PROVIDERS=http://localhost:14000 \
  TEST_PG_ADMIN_URL=postgres://postgres:postgres@localhost:15432/postgres TEST_NATS_URL=nats://localhost:14222 \
  TEST_REDIS_URL=redis://localhost:16379 TEST_S3_ENDPOINT=http://localhost:18333
docker compose up --build -d && docker compose logs -f demo-seed
pnpm install && pnpm typecheck && pnpm lint && pnpm test
# Full-length outage tests (10 minutes / 1 hour, real wall-clock time):
E2E_LONG=1 pnpm vitest run --project e2e tests/e2e/workflow-outage.long.test.ts
E2E_LONG=1 pnpm vitest run --project e2e tests/e2e/partner-downtime.long.test.ts
docker compose down -v      # removes only this copy's containers and volumes
```

## 4. Stop a service and watch the rest cope

Pick a certificate number from `docker compose logs demo-seed`.

```bash
N=SP-2026-XXXX-XXXX-XXXX

# Approvals down: verification unaffected, other services fine, nothing lost
docker compose stop workflow
curl -s localhost:8080/api/verify/$N            # still VALID
docker compose start workflow

# Broker down: decisions still succeed (events wait in each service's outbox), verification stays fresh
docker compose stop nats
#   ...approve something in the UI as officer1/officer2...
docker compose start nats                        # the queued events flow; issuance continues

# Redis down: cache bypassed, rate limiting degrades to a stricter per-replica limit
docker compose stop redis && curl -s localhost:8080/api/verify/$N && docker compose start redis

# Certificate service down: terminal answers continue; VALID turns UNVERIFIABLE after 30 s (by design)
docker compose stop certificate && sleep 35 && curl -s localhost:8080/api/verify/$N && docker compose start certificate

# Kill the issuance worker mid-batch: approve a large batch, then
docker compose kill certificate && docker compose start certificate   # finishes with no gaps or duplicates
```

### Make the providers misbehave
```bash
# WhatsApp down → SMS fallback
curl -s -XPOST localhost:4000/_chaos/whatsapp -H 'content-type: application/json' -d '{"offline":true}'
# WhatsApp accepts but responses time out (ambiguous) → reconciled, no SMS duplicate
curl -s -XPOST localhost:4000/_chaos/whatsapp -H 'content-type: application/json' -d '{"offline":false,"timeoutRate":1,"hangMs":8000}'
# Duplicate / out-of-order / dropped receipts
curl -s -XPOST localhost:4000/_chaos/whatsapp -H 'content-type: application/json' -d '{"timeoutRate":0,"duplicateCallbackRate":0.5,"reorderCallbacks":true,"dropCallbackRate":0.3}'
# Partner portal offline (webhooks retry, then deliver when it is back)
curl -s -XPOST localhost:4000/_chaos/partner/demo-portal -H 'content-type: application/json' -d '{"offline":true}'
curl -s -XPOST localhost:4000/_reset            # everything healthy again
```

### Partner API
```bash
KEY=spk_...   # from `docker compose logs demo-seed`
curl -s -XPOST localhost:8080/api/partner/v1/verify -H "x-api-key: $KEY" -H 'content-type: application/json' \
  -d "{\"certificates\":[{\"number\":\"$N\",\"name\":\"Asha Kumari\"}]}"
```
Revoke that certificate as `state` in the UI, then look at
http://localhost:4000/partner-portal/demo-portal/webhooks for the signed notification.

### Rebuild verification from the journal
```bash
docker compose exec verification-public wget -qO- --header="x-internal-token: dev-internal-token-change-me" \
  --post-data='' http://localhost:3000/internal/projection/rebuild
docker compose exec verification-public wget -qO- --header="x-internal-token: dev-internal-token-change-me" \
  http://localhost:3000/internal/projection/status      # last_rebuild.ok = true, digest == authoritative
```

## 5. Security spot checks
```bash
# Each service can only reach its own database
docker compose exec postgres sh -c "PGPASSWORD=intake_app_devsecret psql -h localhost -U intake_app -d certificate -c 'select 1'"
#   → FATAL: permission denied … User does not have CONNECT privilege.
# The journal is append-only even for its own service
docker compose exec postgres psql -U postgres -d certificate -c "update certificate_journal set type='x'"
#   → ERROR: certificate_journal is append-only
# The certificate bucket is private
curl -s -o /dev/null -w '%{http_code}\n' localhost:8333/skillpass-certificates/   # 403
# Internal endpoints are not exposed through the gateway
curl -s -o /dev/null -w '%{http_code}\n' localhost:8080/api/certificate/internal/journal   # 404
```

## 6. Reset
```bash
docker compose down -v      # removes all data; the next `up` starts fresh with new demo data
```

## Troubleshooting
* **A port is already in use**: stop the conflicting process, or change the host port in
  `docker-compose.yml`.
* **`demo-seed` exited 1**: run `docker compose up demo-seed` again (it is idempotent) and read its
  log; usually a service was still starting.
* **Verification says UNVERIFIABLE right after startup**: it has not yet confirmed it is caught up
  with the certificate journal. That takes a few seconds.
