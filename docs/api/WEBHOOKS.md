# Webhooks for partner portals

SkillPass sends you a webhook when a certificate **you have checked** through the partner API
(`POST /api/partner/v1/verify`) is later **revoked** (cancelled) or **replaced** (a corrected
certificate supersedes it).

You are also notified when the change happened *just before* your check was recorded. Each check
records the certificate version you were shown. If the certificate is already at a newer revoked or
replaced version by the time we store your check, the webhook is sent straight away. If you checked
after the change, you saw the new status in your response, so no webhook is sent.

## Registration

The state office registers your portal with an `https` URL and gives you two values. Each is shown
only once.

- **Webhook signing secret** (`whsec_…`): used to verify our signatures.
- **API key** (`spk_<keyId>_<secret>`): used for the partner API.

URLs that resolve to private, loopback or link-local addresses are refused. Redirects are not
followed.

## Request

```
POST /your/webhook/path HTTP/1.1
Content-Type: application/json
User-Agent: SkillPass-Webhooks/1.0
X-SkillPass-Event-Id: 5d7f6c1e-3a1b-4b5e-9d0e-2f6b3f7e8a90
X-SkillPass-Signature: t=1795850102,v1=3b0f6c2d9e…(64 hex chars)

{"id":"5d7f6c1e-3a1b-4b5e-9d0e-2f6b3f7e8a90","type":"certificate.replaced","occurredAt":"2026-11-28T10:15:02.120Z",
 "data":{"certificateNumber":"SP-2026-7K3Q-M9XD-2HTA","status":"SUPERSEDED","version":2,"replacedBy":"SP-2026-Q1WE-8RTY-ZX3C"}}
```

| `type` | `data.status` | Meaning |
|---|---|---|
| `certificate.revoked` | `REVOKED` | The certificate was cancelled and is no longer valid. |
| `certificate.replaced` | `SUPERSEDED` | The certificate was replaced, for example after a name correction. `data.replacedBy` is the new, valid number. |

`id` is the same value as `X-SkillPass-Event-Id`. `version` is the certificate's lifecycle version.

## Verifying the signature

The header is `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Verify it as follows:

1. Compute the HMAC over the **exact raw bytes** of the body. Do this before any JSON parsing or
   reformatting.
2. Compare the result in constant time.
3. Reject the request if `t` is more than **5 minutes** away from your clock. This is replay
   protection.

### Node.js

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifySkillPass(secret, signatureHeader, rawBody, toleranceSec = 300) {
  const parts = Object.fromEntries(signatureHeader.split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const a = Buffer.from(parts.v1);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Express: read the raw body, verify, then parse.
app.post('/skillpass/webhooks', express.raw({ type: 'application/json' }), (req, res) => {
  const raw = req.body.toString('utf8');
  if (!verifySkillPass(process.env.SKILLPASS_WEBHOOK_SECRET, req.get('x-skillpass-signature') ?? '', raw)) return res.sendStatus(401);
  const event = JSON.parse(raw);
  // dedupe on event.id, enqueue your own processing, then:
  res.sendStatus(200);
});
```

### Python

```python
import hashlib, hmac, time

def verify_skillpass(secret: str, signature_header: str, raw_body: bytes, tolerance: int = 300) -> bool:
    try:
        parts = dict(p.split("=", 1) for p in signature_header.split(","))
        t = int(parts["t"])
        v1 = parts["v1"]
    except (KeyError, ValueError):
        return False
    if abs(int(time.time()) - t) > tolerance:
        return False
    expected = hmac.new(secret.encode(), f"{t}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, v1)
```

The implementation SkillPass uses is `signWebhook` / `verifyWebhookSignature` in
`packages/shared/src/crypto.ts`. Its tests check that a tampered body, a wrong secret and a stale
timestamp are all rejected.

## Delivery semantics

- **At least once.** The same event can arrive more than once, for example after a timeout on our
  side. Deduplicate on `X-SkillPass-Event-Id`, and make your handler idempotent.
- **Acknowledge quickly.** Respond with any `2xx` within 5 seconds, then do your own processing
  asynchronously. Anything else counts as a failure: non-2xx, a timeout, a connection error, or a
  redirect.
- **Retries.** Exponential backoff with jitter, starting at about 1 second and capped at 1 hour
  between attempts, for up to **72 hours**. Every webhook is stored before the first attempt. If
  your portal is offline for an hour, or a day, you still receive every event once you are back.
- **After 72 hours** the job is marked `DEAD`. The state office can see dead jobs and redeliver them
  manually once you have fixed your endpoint.
- **Ordering** is not guaranteed across certificates. For any one certificate, the states that
  trigger webhooks are terminal, so a certificate produces at most one webhook per partner.
- **The verify API is the source of truth.** If in doubt, re-check the certificate with
  `POST /api/partner/v1/verify`.
