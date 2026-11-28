# Assumptions and Policy Decisions

Each item is a point where the brief was unclear. The decision is what is implemented and is
configurable where noted.

| # | Question | Decision | Why |
|---|---|---|---|
| A-1 | When does a batch's rule version get fixed? | **On submission of each revision.** Drafts preview against the current version. A sent-back batch that is fixed becomes a *new revision* judged by the rule current at its submission. Earlier revisions keep their own version, evaluations and votes forever. | A returned batch was never decided, so it is decided under the rules in force when it is decided. History is never rewritten. |
| A-2 | "More than one officer" | `DISTRICT_QUORUM` distinct officers (default 2), counted by distinct actual person *and* distinct represented officer | Stops one person counting twice through delegation. |
| A-3 | What happens to a vote when someone else sends the batch back? | Any single send-back or reject at a stage ends that stage. Approvals already cast stay recorded on that revision. | One officer finding a problem is enough to stop it; agreement is needed only to *advance*. |
| A-4 | "Big batch" | ≥ `QUALITY_THRESHOLD` candidates (default 50) | Configurable data, not code. |
| A-5 | Who can override eligibility? | Only the state office, at the final stage, per candidate, with a mandatory reason | Keeps the override rare and accountable. |
| A-6 | Stage deadlines | `SLA_HOURS` per stage (district 48 h, quality 48 h, state 24 h). Demo mode uses minutes. Overdue: reassign to the delegate, else the least-loaded colleague, else escalate to state | Brief: "without anyone having to chase it". |
| A-7 | Candidate identity | Centres provide an ID type and number. Only an HMAC of it is stored. The same ID means the same candidate across centres | One certificate per person per course must hold across centres. |
| A-8 | Retaking a course while holding an active certificate | Allowed to train, but issuance is skipped (`SKIPPED_ALREADY_CERTIFIED`) | Never two active certificates (N-2). |
| A-9 | What can a candidate correct? | Name (and date of birth) on the certificate, via a request the state office decides | The brief only mentions name spelling. |
| A-10 | What does a public check reveal? | Status, masked name (`R*** K***`), course title, issue date, and the replacement number if replaced. Never phone, ID, marks or the PDF | N-6. The number is unguessable (50+ bits). |
| A-11 | What does a partner see? | The same as the public, per item, plus the full name only if the partner sends the name it holds and it matches (`nameMatch: true/false`). We never return a name the partner did not already have | Partners need to confirm a name, but bulk enumeration must not leak PII. |
| A-12 | "Within a fair usage limit" | Weighted token bucket per key (default 5,000 burst, 50 lookups/s refill) | Lookups, not HTTP calls, are what cost us. |
| A-13 | "Tell partners straight away" | Webhook on revoke or replace to every partner that checked that certificate within the last 365 days, retried for 72 h, then dead-lettered for manual redelivery | Bounded subscription growth. |
| A-14 | Spreadsheet format | CSV (UTF-8) with a documented header, max 2 MB and 2,000 rows. XLSX is not supported (centres "Save As CSV") | Removes a whole class of parser vulnerabilities. Stated limitation. |
| A-15 | Certificate on the phone | The WhatsApp/SMS message carries the certificate number, the public verification link and a portal link. The PDF is downloaded after OTP login | Never send a bearer link to a PDF over SMS. |
| A-16 | Brief says "cancelled" | Implemented as `REVOKED` (with reason). "Replaced" is `SUPERSEDED` | Precise lifecycle names. |
