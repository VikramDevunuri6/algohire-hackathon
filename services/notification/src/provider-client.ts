export type Channel = 'whatsapp' | 'sms';
export type ProviderStatus = 'NOT_FOUND' | 'ACCEPTED' | 'SENT' | 'DELIVERED' | 'FAILED' | 'EXPIRED';

export type SendResult =
  | { kind: 'accepted'; providerMessageId: string }
  /** We cannot know whether the provider accepted it (timeout, 500/502/504, connection reset). */
  | { kind: 'ambiguous'; error: string }
  /** The provider definitely did not accept it (connection refused, 503, 4xx). */
  | { kind: 'rejected'; error: string; permanent: boolean };

export interface MessagingProvider {
  send(input: { clientRef: string; to: string; body: string; ttlSeconds: number; callbackUrl: string }): Promise<SendResult>;
  /** Reconciliation. 'UNREACHABLE' when the provider cannot be asked right now. */
  status(clientRef: string): Promise<ProviderStatus | 'UNREACHABLE'>;
}

/**
 * HTTP client for a provider implementing the contract in ARCHITECTURE §9.1. The classification
 * of failures matters: only a *definite* non-acceptance may lead to another channel; anything
 * ambiguous must be reconciled first.
 */
export class HttpProvider implements MessagingProvider {
  constructor(
    private readonly baseUrl: string,
    readonly channel: Channel,
    private readonly timeoutMs: number,
  ) {}

  async send(input: { clientRef: string; to: string; body: string; ttlSeconds: number; callbackUrl: string }): Promise<SendResult> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/${this.channel}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const msg = String((err as Error)?.cause ?? err);
      if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(msg)) return { kind: 'rejected', error: msg, permanent: false };
      return { kind: 'ambiguous', error: msg }; // timeout / reset: it may have been accepted
    }
    if (res.status === 200 || res.status === 202) {
      const body = (await res.json()) as { providerMessageId: string };
      return { kind: 'accepted', providerMessageId: body.providerMessageId };
    }
    if (res.status === 503 || res.status === 429) return { kind: 'rejected', error: `HTTP ${res.status}`, permanent: false };
    if (res.status >= 400 && res.status < 500) return { kind: 'rejected', error: `HTTP ${res.status}`, permanent: true };
    return { kind: 'ambiguous', error: `HTTP ${res.status}` };
  }

  async status(clientRef: string): Promise<ProviderStatus | 'UNREACHABLE'> {
    try {
      const res = await fetch(`${this.baseUrl}/${this.channel}/messages/${encodeURIComponent(clientRef)}`, { signal: AbortSignal.timeout(this.timeoutMs) });
      if (res.status === 404) return 'NOT_FOUND';
      if (!res.ok) return 'UNREACHABLE';
      return ((await res.json()) as { status: ProviderStatus }).status;
    } catch {
      return 'UNREACHABLE';
    }
  }
}
