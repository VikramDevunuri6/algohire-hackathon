import { randomInt, scrypt as scryptCb, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import type { CryptoKey } from '@skillpass/shared';
import {
  type Db,
  type EventEnvelope,
  type Logger,
  type Principal,
  type Role,
  type Tx,
  AppError,
  enqueue,
  hmacHex,
  makeEvent,
  safeEqual,
  signToken,
  unauthorized,
} from '@skillpass/shared';
import { candidatePrincipals, otpChallenges, users } from './schema.js';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(pw, salt, 32);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, saltB64, hashB64] = stored.split('$');
  if (alg !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(pw, Buffer.from(saltB64, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}

/** Sends an OTP by SMS. In this project, the provider stand-in. */
export interface OtpSender {
  send(phone: string, text: string, clientRef: string): Promise<void>;
}

export interface IdentityConfig {
  staffTokenTtlSec: number;
  candidateTokenTtlSec: number;
  otpTtlSec: number;
  otpMaxAttempts: number;
  otpMaxPerWindow: number;
  otpSecret: string;
  maxFailedLogins: number;
}

export const DEFAULT_IDENTITY_CONFIG: Omit<IdentityConfig, 'otpSecret'> = {
  staffTokenTtlSec: 8 * 3600,
  candidateTokenTtlSec: 30 * 60,
  otpTtlSec: 5 * 60,
  otpMaxAttempts: 5,
  otpMaxPerWindow: 3,
  maxFailedLogins: 5,
};

// A fixed dummy hash so a login for an unknown user costs the same as a wrong password.
const DUMMY_HASH = 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

export class IdentityService {
  constructor(
    private readonly db: Db,
    private readonly signingKey: CryptoKey,
    private readonly otp: OtpSender,
    private readonly cfg: IdentityConfig,
    private readonly log: Logger,
    private readonly onCommit: () => void = () => undefined,
  ) {}

  /** Staff login. Uniform errors (no user enumeration) and a lockout after repeated failures. */
  async login(username: string, password: string) {
    const [u] = await this.db.select().from(users).where(eq(users.username, username.toLowerCase()));
    const ok = await verifyPassword(password, u?.passwordHash ?? DUMMY_HASH);
    if (!u || !u.active) throw unauthorized('Invalid username or password');
    if (u.lockedUntil && u.lockedUntil > new Date()) throw new AppError(423, 'LOCKED', 'Too many failed attempts; try again later');
    if (!ok) {
      await this.db
        .update(users)
        .set({
          failedLogins: sql`${users.failedLogins} + 1`,
          lockedUntil: sql`CASE WHEN ${users.failedLogins} + 1 >= ${this.cfg.maxFailedLogins} THEN now() + interval '15 minutes' ELSE NULL END`,
        })
        .where(eq(users.id, u.id));
      throw unauthorized('Invalid username or password');
    }
    await this.db.update(users).set({ failedLogins: 0, lockedUntil: null }).where(eq(users.id, u.id));
    const p: Principal = { sub: u.id, role: u.role as Role, name: u.name, districtId: u.districtId ?? undefined, centreId: u.centreId ?? undefined };
    return { token: await signToken(this.signingKey, p, this.cfg.staffTokenTtlSec), user: p, expiresIn: this.cfg.staffTokenTtlSec };
  }

  private codeHash(challengeId: string, code: string) {
    return hmacHex(this.cfg.otpSecret, `${challengeId}:${code}`);
  }

  /**
   * Starts an OTP login. Always answers the same way whether or not the candidate exists, so the
   * endpoint cannot be used to discover who is registered. Rate limited per candidate.
   */
  async requestOtp(phone: string, dateOfBirth: string): Promise<{ challengeId: string; code?: string }> {
    const fakeId = randomBytes(16).toString('hex');
    const [cand] = await this.db
      .select()
      .from(candidatePrincipals)
      .where(and(eq(candidatePrincipals.phone, phone), eq(candidatePrincipals.dateOfBirth, dateOfBirth)))
      .limit(1);
    if (!cand) return { challengeId: fakeId };
    const recent = await this.db.execute(sql`
      SELECT count(*)::int AS n FROM otp_challenges WHERE candidate_id = ${cand.candidateId} AND created_at > now() - interval '15 minutes'`);
    if (Number(recent.rows[0]!.n) >= this.cfg.otpMaxPerWindow) {
      this.log.warn({ candidateId: cand.candidateId }, 'OTP request rate limit hit');
      return { challengeId: fakeId };
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const [ch] = await this.db
      .insert(otpChallenges)
      .values({ candidateId: cand.candidateId, codeHash: 'pending', expiresAt: sql`now() + make_interval(secs => ${this.cfg.otpTtlSec})` })
      .returning();
    await this.db.update(otpChallenges).set({ codeHash: this.codeHash(ch!.id, code) }).where(eq(otpChallenges.id, ch!.id));
    try {
      await this.otp.send(phone, `Your SkillPass login code is ${code}. It expires in ${Math.round(this.cfg.otpTtlSec / 60)} minutes. Do not share it.`, `otp:${ch!.id}`);
    } catch (err) {
      this.log.warn({ err: String(err) }, 'OTP delivery failed');
    }
    // `code` is returned to the caller only so DEMO_MODE can display it; the HTTP layer strips it otherwise.
    return { challengeId: ch!.id, code };
  }

  async verifyOtp(challengeId: string, code: string) {
    const generic = () => unauthorized('Invalid or expired code');
    if (!/^[0-9a-f-]{36}$/.test(challengeId) || !/^\d{6}$/.test(code)) throw generic();
    const result = await this.db.transaction(async (tx) => {
      const [ch] = await tx
        .select()
        .from(otpChallenges)
        .where(and(eq(otpChallenges.id, challengeId), isNull(otpChallenges.consumedAt), gt(otpChallenges.expiresAt, sql`now()`)))
        .for('update');
      if (!ch || ch.attempts >= this.cfg.otpMaxAttempts) return null;
      if (!safeEqual(ch.codeHash, this.codeHash(ch.id, code))) {
        await tx.update(otpChallenges).set({ attempts: sql`${otpChallenges.attempts} + 1` }).where(eq(otpChallenges.id, ch.id));
        return null;
      }
      await tx.update(otpChallenges).set({ consumedAt: sql`now()` }).where(eq(otpChallenges.id, ch.id));
      const [cand] = await tx.select().from(candidatePrincipals).where(eq(candidatePrincipals.candidateId, ch.candidateId));
      return cand ?? null;
    });
    if (!result) throw generic();
    const p: Principal = { sub: `candidate:${result.candidateId}`, role: 'CANDIDATE', name: result.name, candidateId: result.candidateId };
    return { token: await signToken(this.signingKey, p, this.cfg.candidateTokenTtlSec), user: p, expiresIn: this.cfg.candidateTokenTtlSec };
  }

  async onCandidateUpserted(tx: Tx, e: EventEnvelope<{ candidateId: string; name: string; phone: string; dateOfBirth: string; version: number }>) {
    const c = e.payload;
    await tx
      .insert(candidatePrincipals)
      .values({ candidateId: c.candidateId, name: c.name, phone: c.phone, dateOfBirth: c.dateOfBirth, version: c.version })
      .onConflictDoUpdate({
        target: candidatePrincipals.candidateId,
        set: { name: c.name, phone: c.phone, dateOfBirth: c.dateOfBirth, version: c.version },
        setWhere: sql`${candidatePrincipals.version} < ${c.version}`,
      });
  }

  /** Creates or updates a staff user and publishes the directory snapshot (used by workflow). */
  async upsertUser(input: { id: string; username: string; password: string; name: string; role: Role; districtId?: string; centreId?: string }) {
    const passwordHash = await hashPassword(input.password);
    await this.db.transaction(async (tx) => {
      const [u] = await tx
        .insert(users)
        .values({ id: input.id, username: input.username.toLowerCase(), passwordHash, name: input.name, role: input.role, districtId: input.districtId, centreId: input.centreId })
        .onConflictDoUpdate({
          target: users.id,
          set: { name: input.name, role: input.role, districtId: input.districtId ?? null, centreId: input.centreId ?? null, version: sql`${users.version} + 1` },
        })
        .returning();
      await enqueue(
        tx,
        makeEvent('identity', {
          type: 'user.upserted',
          aggregateType: 'user',
          aggregateId: u!.id,
          aggregateVersion: u!.version,
          kind: 'snapshot',
          actor: { system: 'identity' },
          payload: { userId: u!.id, name: u!.name, role: u!.role, districtId: u!.districtId, centreId: u!.centreId, active: u!.active, version: u!.version },
        }),
      );
    });
    this.onCommit();
  }

  /** DEMO_MODE only: candidates who can log in, for the demo picker on the sign-in page. */
  async demoCandidates() {
    return this.db
      .select({ name: candidatePrincipals.name, phone: candidatePrincipals.phone, dateOfBirth: candidatePrincipals.dateOfBirth })
      .from(candidatePrincipals)
      .orderBy(candidatePrincipals.name)
      .limit(200);
  }

  async listUsers() {
    return this.db
      .select({ id: users.id, username: users.username, name: users.name, role: users.role, districtId: users.districtId, centreId: users.centreId, active: users.active })
      .from(users)
      .orderBy(desc(users.role), users.username);
  }
}
