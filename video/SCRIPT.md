# Narration Script (93-second recording)

Video: `video/skillpass-walkthrough.mp4` (1920×1080, 93 s, no audio yet). Every scene is live:
real approvals, a real certificate, a real `docker compose stop workflow`.

**How to record your voice**
- Watch the video once, then record while it plays, reading the lines below. Each line starts at
  the time shown, and the on-screen captions tell you where you are.
- Speak at a calm pace (about 150 words per minute). If a line finishes early, pause. Don't rush to
  fill time.
- Any format works (`.m4a` from Voice Memos, `.mp3`, `.wav`). Send me the file path and I'll merge
  it with `video/merge.sh`. If your audio runs a little longer than 93 s, the merge holds the last
  slide so nothing is cut off. The brief's limit is 2 minutes.

## Lines

| Time | On screen | Say |
|---|---|---|
| **0:00 – 0:19** | Architecture diagram | "SkillPass has seven independent services, each owning its own PostgreSQL database. Intake runs versioned course rules, workflow runs approvals, certificate is the authority with an append-only journal, and verification is a read model rebuilt from that journal. They talk only through NATS JetStream, with an outbox and an inbox, so nothing is lost or applied twice." |
| **0:19 – 0:25** | Officer 1 clicks Approve | "Let's follow one certificate. A district officer approves the batch." |
| **0:25 – 0:30** | Officer 2 clicks Approve | "A second officer approves: quorum reached. A row lock means it advances exactly once." |
| **0:30 – 0:35** | State office approves | "The state office gives final approval, which emits a batch-approved event." |
| **0:35 – 0:41** | Certificates appear | "The certificate service issues one PDF per candidate and writes each to its journal." |
| **0:41 – 0:51** | Jaeger trace | "Here is one trace following that approval across services: workflow, certificate, and the notification that sends it by WhatsApp." |
| **0:51 – 0:58** | Verify page: VALID | "Anyone can now verify it, without logging in. This is the page the QR code opens." |
| **0:58 – 1:02** | `docker compose stop workflow` | "Now a failure: I stop the approvals service." |
| **1:02 – 1:07** | Officer queue: HTTP 502 | "Officers can't load their queue, but nothing approved is lost." |
| **1:07 – 1:13** | Verify page: still VALID | "Public verification still answers correctly, because it never depends on approvals." |
| **1:13 – 1:20** | Partner API: HTTP 200 | "Partner portals checking in bulk with an API key keep getting answers too." |
| **1:20 – 1:26** | `docker compose start workflow` | "I start it again, and it picks up exactly where it left off." |
| **1:26 – 1:33** | Closing slide | "We test exactly these failures: workers killed mid-batch, ten-minute outages and partners offline for an hour. Thank you." |

## Plain read-through (same words, for practice)

SkillPass has seven independent services, each owning its own PostgreSQL database. Intake runs
versioned course rules, workflow runs approvals, certificate is the authority with an append-only
journal, and verification is a read model rebuilt from that journal. They talk only through NATS
JetStream, with an outbox and an inbox, so nothing is lost or applied twice.

Let's follow one certificate. A district officer approves the batch. A second officer approves:
quorum reached. A row lock means it advances exactly once. The state office gives final approval,
which emits a batch-approved event. The certificate service issues one PDF per candidate and writes
each to its journal. Here is one trace following that approval across services: workflow,
certificate, and the notification that sends it by WhatsApp. Anyone can now verify it, without
logging in. This is the page the QR code opens.

Now a failure: I stop the approvals service. Officers can't load their queue, but nothing approved
is lost. Public verification still answers correctly, because it never depends on approvals.
Partner portals checking in bulk with an API key keep getting answers too. I start it again, and it
picks up exactly where it left off.

We test exactly these failures: workers killed mid-batch, ten-minute outages and partners offline
for an hour. Thank you.

## Re-recording the video

`node video/record.mjs` (with the stack running) records a fresh take with a new demo batch. It
briefly stops and restarts the `workflow` service. Scene times are written to `video/timeline.json`.
