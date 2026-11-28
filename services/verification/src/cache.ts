import type { Redis } from 'ioredis';

export interface CachedCert {
  certificateId: string;
  number: string;
  candidateId: string;
  courseTitle: string;
  holderName: string;
  issuedAt: string;
  status: string;
  version: number;
  replacedByNumber: string | null;
}

/**
 * Compare-and-set on version: a write only lands if it is newer than what is cached. This closes
 * the race where a slow reader writes back an older ACTIVE row after the projector has already
 * cached the REVOKED one.
 */
const CAS_SET = `
local n = 0
for i = 1, #KEYS do
  local cur = redis.call('HGET', KEYS[i], 'v')
  local v = tonumber(ARGV[(i - 1) * 2 + 2])
  if (not cur) or tonumber(cur) < v then
    redis.call('HSET', KEYS[i], 'v', v, 'd', ARGV[(i - 1) * 2 + 3])
    redis.call('PEXPIRE', KEYS[i], ARGV[1])
    n = n + 1
  end
end
return n`;

/** Redis is an accelerator only: every method fails soft and callers fall back to Postgres. */
export class VerifyCache {
  constructor(
    private readonly redis: Redis,
    private readonly ttlMs = 10_000,
  ) {}

  private key(generation: number, number: string) {
    return `vcert:${generation}:${number}`;
  }

  async getMany(generation: number, numbers: string[]): Promise<Map<string, CachedCert>> {
    const out = new Map<string, CachedCert>();
    if (numbers.length === 0) return out;
    const pipeline = this.redis.pipeline();
    for (const n of numbers) pipeline.hget(this.key(generation, n), 'd');
    const results = await pipeline.exec();
    results?.forEach(([err, val], i) => {
      if (!err && typeof val === 'string') out.set(numbers[i]!, JSON.parse(val) as CachedCert);
    });
    return out;
  }

  async storeMany(generation: number, certs: CachedCert[]): Promise<void> {
    if (certs.length === 0) return;
    const keys = certs.map((c) => this.key(generation, c.number));
    const args: (string | number)[] = [this.ttlMs];
    for (const c of certs) args.push(c.version, JSON.stringify(c));
    await this.redis.eval(CAS_SET, keys.length, ...keys, ...args);
  }
}
