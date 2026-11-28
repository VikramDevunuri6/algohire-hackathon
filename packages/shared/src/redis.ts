import { Redis } from 'ioredis';

/**
 * Redis client that fails fast instead of queueing commands while disconnected: every caller has
 * a degraded path (bypass the cache, local conservative rate limit), and a queued command would
 * just add latency to it.
 */
export function createRedis(url: string): Redis {
  return new Redis(url, {
    lazyConnect: false,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    commandTimeout: 500,
    retryStrategy: (times) => Math.min(times * 200, 2_000),
  });
}

export type { Redis };
