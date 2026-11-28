import { execFileSync } from 'node:child_process';
import { waitFor } from '../support/infra.js';

export const GATEWAY = process.env.E2E_GATEWAY ?? 'http://localhost:8080';
export const PROVIDERS = process.env.E2E_PROVIDERS ?? 'http://localhost:4000';
export const DEMO_PASSWORD = process.env.DEMO_PASSWORD ?? 'skillpass-demo';
const DOCKER = process.env.DOCKER_BIN ?? (process.platform === 'darwin' ? '/Applications/Docker.app/Contents/Resources/bin/docker' : 'docker');

export async function api(method: string, path: string, opts: { token?: string; body?: unknown; csv?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.csv !== undefined) {
    headers['content-type'] = 'text/csv';
    body = opts.csv;
  } else if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(GATEWAY + path, { method, headers, body, signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- e2e responses are asserted structurally
  return { status: res.status, body: json as any };
}

export async function login(username: string): Promise<string> {
  return waitFor(async () => {
    const r = await api('POST', '/api/identity/auth/login', { body: { username, password: DEMO_PASSWORD } });
    return r.status === 200 ? (r.body.token as string) : undefined;
  }, { timeout: 60_000, interval: 500 });
}

/** Runs `docker compose …` against the stack (used to stop/start services in failure tests). */
export function compose(...args: string[]) {
  return execFileSync(DOCKER, ['compose', ...args], { cwd: new URL('../..', import.meta.url).pathname, stdio: 'pipe' }).toString();
}

export async function waitHealthy(service: string) {
  await waitFor(async () => compose('ps', service, '--format', '{{.Status}}').includes('healthy'), { timeout: 120_000, interval: 1_000 });
}
