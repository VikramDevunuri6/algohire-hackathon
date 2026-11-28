import type { Redis } from 'ioredis';

export interface Limit {
  /** Bucket size: the largest burst allowed. */
  capacity: number;
  /** Tokens added per second. */
  refillPerSec: number;
}

export interface Decision {
  allowed: boolean;
  retryAfterMs: number;
  remaining: number;
  degraded: boolean;
}

/**
 * Atomic token bucket in Redis, using the Redis server clock (TIME) so every replica agrees on
 * time. `cost` is the number of certificate lookups the request performs.
 */
const TOKEN_BUCKET = `
local cap = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then tokens = cap; ts = now end
tokens = math.min(cap, tokens + math.max(0, now - ts) / 1000 * rate)
local allowed = 0
local retry = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  retry = math.ceil((cost - tokens) / rate * 1000)
end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(cap / rate * 1000) + 1000)
return {allowed, retry, math.floor(tokens)}`;

class LocalBucket {
  private tokens: number;
  private ts = Date.now();
  constructor(private readonly limit: Limit) {
    this.tokens = limit.capacity;
  }
  take(cost: number): Decision {
    const now = Date.now();
    this.tokens = Math.min(this.limit.capacity, this.tokens + ((now - this.ts) / 1000) * this.limit.refillPerSec);
    this.ts = now;
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return { allowed: true, retryAfterMs: 0, remaining: Math.floor(this.tokens), degraded: true };
    }
    return { allowed: false, retryAfterMs: Math.ceil(((cost - this.tokens) / this.limit.refillPerSec) * 1000), remaining: Math.floor(this.tokens), degraded: true };
  }
}

/**
 * Weighted, global rate limiter. If Redis is unreachable it degrades to a per-replica bucket
 * holding only 1/replicas of the limit, so the global limit can never be exceeded while Redis is
 * down (stricter than necessary, never looser).
 */
export class RateLimiter {
  private readonly local = new Map<string, LocalBucket>();

  constructor(
    private readonly redis: Redis | undefined,
    private readonly replicasHint: number,
  ) {}

  async take(key: string, limit: Limit, cost: number): Promise<Decision> {
    if (cost > limit.capacity) return { allowed: false, retryAfterMs: 0, remaining: 0, degraded: false };
    if (this.redis && this.redis.status === 'ready') {
      try {
        const [allowed, retry, remaining] = (await this.redis.eval(TOKEN_BUCKET, 1, `rl:${key}`, limit.capacity, limit.refillPerSec, cost)) as [number, number, number];
        return { allowed: allowed === 1, retryAfterMs: retry, remaining, degraded: false };
      } catch {
        // fall through to the conservative local limiter
      }
    }
    return this.localTake(key, limit, cost);
  }

  private localTake(key: string, limit: Limit, cost: number): Decision {
    const share: Limit = { capacity: Math.max(1, Math.floor(limit.capacity / this.replicasHint)), refillPerSec: limit.refillPerSec / this.replicasHint };
    let b = this.local.get(key);
    if (!b) {
      b = new LocalBucket(share);
      this.local.set(key, b);
    }
    if (cost > share.capacity) return { allowed: false, retryAfterMs: 1_000, remaining: 0, degraded: true };
    return b.take(cost);
  }
}

/** Bounded concurrency: fail fast instead of queueing without limit (bulkhead). */
export class Semaphore {
  private inFlight = 0;
  constructor(readonly max: number) {}
  tryAcquire(): (() => void) | null {
    if (this.inFlight >= this.max) return null;
    this.inFlight++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.inFlight--;
      }
    };
  }
}
