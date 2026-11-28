import { getToken, logout } from './auth';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

/** fetch wrapper: adds the bearer token, parses JSON, turns error bodies into ApiError. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- UI reads loosely typed JSON
export async function api<T = any>(method: string, path: string, body?: unknown, opts: { csv?: boolean; auth?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token && opts.auth !== false) headers.authorization = `Bearer ${token}`;
  let payload: string | undefined;
  if (body !== undefined) {
    headers['content-type'] = opts.csv ? 'text/csv' : 'application/json';
    payload = opts.csv ? String(body) : JSON.stringify(body);
  }
  const res = await fetch(path, { method, headers, body: payload });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = text;
  }
  if (!res.ok) {
    const err = (json as { error?: { message?: string; details?: unknown } } | undefined)?.error;
    if (res.status === 401 && token && opts.auth !== false) logout();
    throw new ApiError(res.status, err?.message ?? `HTTP ${res.status}`, err?.details);
  }
  return json as T;
}

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
