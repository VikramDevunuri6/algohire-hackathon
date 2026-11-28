import { readFileSync } from 'node:fs';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { importPKCS8, importSPKI, jwtVerify, SignJWT, type CryptoKey } from 'jose';
import { forbidden, unauthorized } from './errors.js';

export type Role = 'CENTRE' | 'DISTRICT_OFFICER' | 'QUALITY' | 'STATE' | 'CANDIDATE';

export interface Principal {
  sub: string;
  role: Role;
  name: string;
  districtId?: string;
  centreId?: string;
  candidateId?: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      principal?: Principal;
    }
  }
}

export const JWT_ISSUER = 'skillpass-identity';
export const JWT_AUDIENCE = 'skillpass';
const ALG = 'RS256';

function readKey(inline: string | undefined, file: string | undefined): string {
  if (inline) return inline.replace(/\\n/g, '\n');
  if (file) return readFileSync(file, 'utf8');
  throw new Error('JWT key not configured');
}

export async function loadPublicKey(): Promise<CryptoKey> {
  return importSPKI(readKey(process.env.JWT_PUBLIC_KEY, process.env.JWT_PUBLIC_KEY_FILE), ALG);
}

export async function loadPrivateKey(): Promise<CryptoKey> {
  return importPKCS8(readKey(process.env.JWT_PRIVATE_KEY, process.env.JWT_PRIVATE_KEY_FILE), ALG);
}

export async function signToken(key: CryptoKey, p: Principal, ttlSeconds: number): Promise<string> {
  return new SignJWT({ role: p.role, name: p.name, districtId: p.districtId, centreId: p.centreId, candidateId: p.candidateId })
    .setProtectedHeader({ alg: ALG })
    .setSubject(p.sub)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(key);
}

export async function verifyToken(key: CryptoKey, token: string): Promise<Principal> {
  const { payload } = await jwtVerify(token, key, { issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithms: [ALG] });
  if (!payload.sub || typeof payload.role !== 'string') throw new Error('malformed token');
  return {
    sub: payload.sub,
    role: payload.role as Role,
    name: String(payload.name ?? ''),
    districtId: payload.districtId as string | undefined,
    centreId: payload.centreId as string | undefined,
    candidateId: payload.candidateId as string | undefined,
  };
}

/**
 * Verifies the bearer token locally with the identity service's public key: no network call,
 * so a service keeps authorizing requests while identity is down. `allowQueryToken` exists only
 * for SSE (EventSource cannot set headers).
 */
export function authenticate(key: CryptoKey, opts: { allowQueryToken?: boolean } = {}): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    let token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token && opts.allowQueryToken && typeof req.query.access_token === 'string') token = req.query.access_token;
    if (!token) return next(unauthorized());
    try {
      req.principal = await verifyToken(key, token);
      next();
    } catch {
      next(unauthorized('Invalid or expired token'));
    }
  };
}

export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.principal) return next(unauthorized());
    if (!roles.includes(req.principal.role)) return next(forbidden(`Requires role ${roles.join(' or ')}`));
    next();
  };
}

export function principal(req: Request): Principal {
  if (!req.principal) throw unauthorized();
  return req.principal;
}
export type { CryptoKey } from 'jose';
