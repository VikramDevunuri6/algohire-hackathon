import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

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
