# Two-Minute Recording Script

Follows docs/INTERVIEW_GUIDE.md §2. The demo stack must be up with fresh demo data
(`docker compose up --build -d`). The seeded **Solar PV** batch waiting at district review is the
certificate you follow. Keep three browser tabs and one terminal ready:

| Tab | URL |
|---|---|
| A | README.md architecture diagram (GitHub or the IDE preview) |
| B | http://localhost:8080 (the web app) |
| C | http://localhost:16686 (Jaeger) |
| Terminal | in the repo, with `docker` on PATH |

## Timeline (target 1:55)

| Time | Show | Say (short) |
|---|---|---|
| 0:00–0:20 | Tab A: diagram | "Seven services, each owning one invariant in its own Postgres database. Intake: rules and batches. Workflow: approvals. Certificate: the authority and an append-only journal. Verification: a read model rebuilt from that journal. Notification and partner: the unreliable outside world. Everything flows outbox → NATS JetStream → inbox." |
| 0:20–0:35 | Tab B: log in as **officer1** (dropdown), open the Solar batch stage, Approve. Switch to **officer2**, Approve | "District approval needs two officers. Each decision locks the stage row, so concurrent approvals advance it exactly once." |
| 0:35–0:45 | Log in as **state**, open the stage, Approve | "The state office gives the final approval; that commits a batch.approved event in the same transaction." |
| 0:45–1:00 | Batch page → Certificates section: certificates appear ACTIVE (live update); copy one number | "Certificate workers claim one job per candidate with a lease and fencing token, store the PDF, and append to the journal." |
| 1:00–1:10 | Open http://localhost:8080/verify/<number> → VALID, masked name | "Verification applied the journal entry; anyone can check without logging in." |
| 1:10–1:20 | Tab C: service `certificate` → a trace that crosses workflow → certificate → notification | "One trace follows the certificate across services." |
| 1:20–1:45 | Terminal: `docker compose stop workflow`, then `curl -s localhost:8080/api/verify/<number>` → VALID; refresh the verify page → VALID; show the officer queue failing (502) | "Approvals are down. Verification doesn't depend on them, so public and partner checks keep answering correctly. Nothing approved before the outage is lost: it is in the outbox." |
| 1:45–1:55 | `docker compose start workflow`; queue loads again | "Workflow is back and picks up where it left off." |

## Commands

```bash
export PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH"   # macOS, if docker is not on PATH
N=<certificate number copied at 0:55>
docker compose stop workflow
curl -s localhost:8080/api/verify/$N; echo
docker compose start workflow
```

## Backup if something goes wrong live
* No certificate appears within ~10 s: the Solar batch has 6 candidates; 2 do not qualify.
  Expect 4 certificates (one fails attendance, one is absent for the practical). Check `docker compose ps` for unhealthy services.
* Already approved in an earlier take: `docker compose down -v && docker compose up --build -d`
  resets everything to fresh demo data (takes ~1 minute after the images are built).
