# Event Catalogue

All events use the envelope in `packages/shared/src/messaging/envelope.ts`:

| Field | Meaning |
|---|---|
| `eventId` | UUID. Used as `Nats-Msg-Id` (broker dedup) and as the inbox key (consumer dedup) |
| `type` | e.g. `certificate.revoked`. The NATS subject is `sp.<producer>.<type>` |
| `aggregateType`, `aggregateId`, `aggregateVersion` | Ordering per aggregate (see ARCHITECTURE §3) |
| `kind` | `snapshot` (payload = full state after the change), `delta` (journal entries, applied in position order) or `trigger` (a command-like fact, idempotent by key) |
| `position` | Only for certificate journal events: gapless global order |
| `occurredAt` | Producer commit time (ISO) |
| `actor` | `{ userId, role, onBehalfOf?, delegationId? }` or `{ system: "<service>" }` |
| `traceparent` | W3C trace context, continued by consumers |

Streams: `INTAKE (sp.intake.>)`, `WORKFLOW (sp.workflow.>)`, `CERT (sp.cert.>)`, `NOTIFY (sp.notify.>)`,
`VERIFY (sp.verify.>)`, `PARTNER (sp.partner.>)`, `IDENTITY (sp.identity.>)`.

## Catalogue

| Subject | Kind | Producer → consumers | Payload (main fields) |
|---|---|---|---|
| `sp.identity.user.upserted` | snapshot | identity → workflow | `userId, name, role, districtId, centreId, active` (officer directory for reassignment) |
| `sp.intake.candidate.upserted` | snapshot | intake → identity, notification | `candidateId, name, phone, dateOfBirth, version` (OTP login, message routing). Contains PII: never forwarded to browsers |
| `sp.intake.revision.submitted` | trigger | intake → workflow | `batchId, revisionNo, centreId, districtId, courseId, courseTitle, ruleVersionId, ruleVersion, candidates[{candidateId, name, qualified, reasons[]}]` |
| `sp.workflow.revision.status_changed` | snapshot | workflow → intake, SSE | `batchId, revisionNo, centreId, districtId, status, stage, reason, version` |
| `sp.workflow.stage.vote_recorded` | trigger | workflow → SSE | `stageId, batchId, revisionNo, decision, actualActorId, representedOfficerId, delegationId` |
| `sp.workflow.stage.reassigned` / `.escalated` | trigger | workflow → SSE | `stageId, from, to, reason` |
| `sp.workflow.batch.approved` | trigger | workflow → certificate | `batchId, revisionNo, courseId, courseTitle, centreId, districtId, ruleVersionId, ruleVersion, approvals[], candidates[{candidateId, name, qualified, override?:{by, reason}}]` |
| `sp.cert.journal.activated` | delta (journal) | certificate → verification, partner, notification, intake | `certificateId, number, candidateId, courseId, courseTitle, holderName, issuedAt, status=ACTIVE, version, replaces?` |
| `sp.cert.journal.revoked` | delta (journal) | certificate → verification, partner, intake | `certificateId, number, status=REVOKED, reason, version` |
| `sp.cert.journal.superseded` | delta (journal) | certificate → verification, partner | `certificateId, number, status=SUPERSEDED, supersededBy{certificateId, number}, version` |
| `sp.cert.issuance.skipped` | trigger | certificate → SSE | `batchId, candidateId, reason (ALREADY_CERTIFIED / NOT_QUALIFIED)` |
| `sp.cert.correction.requested` / `.decided` | snapshot | certificate → SSE | `correctionId, certificateId, status, version` |
| `sp.notify.delivery.updated` | snapshot | notification → SSE | `deliveryId, certificateId, state, channel, version` |
| `sp.verify.partner.checked` | trigger | verification → partner | `partnerId, checks[{certificateId, number, observedVersion}]` |
| `sp.partner.key.changed` | snapshot | partner → verification | `keyId, partnerId, partnerName, secretHash (SHA-256, never the key), status, ratePerSec, burst, version` |

## Consumer behaviour summary

| Consumer | Subjects | Dedup | Ordering |
|---|---|---|---|
| workflow | `sp.intake.revision.submitted`, `sp.identity.user.upserted` | inbox | trigger: idempotent by `(batchId, revisionNo)`; snapshot: version |
| intake | `sp.workflow.revision.status_changed`, `sp.cert.journal.*` | inbox | snapshot: version |
| certificate | `sp.workflow.batch.approved` | inbox + `UNIQUE(batch_id, candidate_id)` on certificates | trigger |
| notification | `sp.cert.journal.activated`, `sp.intake.candidate.upserted` | inbox + `UNIQUE(certificate_id)` on deliveries | trigger / snapshot |
| verification projector | `sp.cert.journal.>` as a non-durable nudge, plus a poll of `GET certificate:/internal/journal` every second | position ≤ checkpoint | **strict global position**; gap → journal catch-up API. The journal, not the broker, is the durable source |
| partner | `sp.cert.journal.>`, `sp.verify.partner.checked` | inbox + `UNIQUE(partner_id, event_id)` on webhook jobs | snapshot by version + terminal guard |
| identity | `sp.intake.candidate.upserted` | inbox | snapshot: version |
| verification | `sp.partner.key.changed` | version | snapshot |
