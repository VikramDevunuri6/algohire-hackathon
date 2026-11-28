import type pg from 'pg';
import type { Logger } from './logger.js';

/**
 * Leader election with a Postgres session advisory lock. Exactly one process holding a session on
 * `pool` can own `key`. If the leader dies its session ends and the lock is released, so another
 * replica takes over within one `retryMs`.
 */
export class AdvisoryLeader {
  private client?: pg.PoolClient;
  private stopped = false;
  private timer?: NodeJS.Timeout;
  leader = false;

  constructor(
    private readonly pool: pg.Pool,
    private readonly key: number,
    private readonly log: Logger,
    private readonly onChange: (isLeader: boolean) => void,
    private readonly retryMs = 2_000,
  ) {}

  start(): void {
    this.stopped = false;
    void this.tick();
  }

  private async tick() {
    if (this.stopped) return;
    try {
      if (!this.client) {
        this.client = await this.pool.connect();
        this.client.on('error', () => this.lose());
      }
      if (!this.leader) {
        const { rows } = await this.client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [this.key]);
        if (rows[0]?.ok) {
          this.leader = true;
          this.log.info({ key: this.key }, 'acquired leadership');
          this.onChange(true);
        }
      } else {
        await this.client.query('SELECT 1'); // liveness of the session that holds the lock
      }
    } catch {
      this.lose();
    }
    this.timer = setTimeout(() => void this.tick(), this.retryMs);
  }

  private lose() {
    if (this.leader) {
      this.leader = false;
      this.log.warn({ key: this.key }, 'lost leadership');
      this.onChange(false);
    }
    try {
      this.client?.release(true);
    } catch {
      /* already released */
    }
    this.client = undefined;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    if (this.client) {
      if (this.leader) await this.client.query('SELECT pg_advisory_unlock($1)', [this.key]).catch(() => undefined);
      this.client.release();
      this.client = undefined;
    }
    if (this.leader) {
      this.leader = false;
      this.onChange(false);
    }
  }
}
