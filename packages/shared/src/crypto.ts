import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const sha256Hex = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');
export const hmacHex = (key: string | Buffer, input: string | Buffer) => createHmac('sha256', key).update(input).digest('hex');

/** Constant-time comparison of two hex/utf8 strings. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Random Crockford base32 string: 5 bits of entropy per character, no ambiguous letters. */
export function randomBase32(length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += CROCKFORD[randomInt(32)];
  return out;
}

/**
 * Unpredictable public certificate number, e.g. `SP-2026-7K3Q-M9XD-2HTA` (60 bits of randomness).
 * Unguessable numbers mean a public lookup cannot be used to enumerate certificates.
 */
export function newCertificateNumber(year = new Date().getUTCFullYear()): string {
  const r = randomBase32(12);
  return `SP-${year}-${r.slice(0, 4)}-${r.slice(4, 8)}-${r.slice(8, 12)}`;
}

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');


/**
 * AES-256-GCM for secrets that must be recoverable (e.g. webhook signing secrets, which we need
 * in clear to sign). `key` is 32 bytes. Output: base64(iv | tag | ciphertext).
 */
export function encryptSecret(plaintext: string, key: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export function decryptSecret(sealed: string, key: Buffer): string {
  const buf = Buffer.from(sealed, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

/** Webhook signature: HMAC-SHA256 over `${timestamp}.${rawBody}` (see docs/api/WEBHOOKS.md). */
export function signWebhook(secret: string, timestamp: number, rawBody: string): string {
  return `t=${timestamp},v1=${hmacHex(secret, `${timestamp}.${rawBody}`)}`;
}

/** Reference verifier, exactly what a partner should implement. */
export function verifyWebhookSignature(secret: string, header: string, rawBody: string, toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1 || Math.abs(nowSec - t) > toleranceSec) return false;
  return safeEqual(parts.v1, hmacHex(secret, `${t}.${rawBody}`));
}
