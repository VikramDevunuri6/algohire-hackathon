export interface User {
  sub: string;
  role: 'CENTRE' | 'DISTRICT_OFFICER' | 'QUALITY' | 'STATE' | 'CANDIDATE';
  name: string;
  districtId?: string;
  centreId?: string;
  candidateId?: string;
}

const KEY = 'skillpass.session';
const listeners = new Set<() => void>();

export function getSession(): { token: string; user: User } | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export const getToken = () => getSession()?.token ?? null;

export function setSession(token: string, user: User) {
  sessionStorage.setItem(KEY, JSON.stringify({ token, user }));
  listeners.forEach((l) => l());
}

export function logout() {
  sessionStorage.removeItem(KEY);
  listeners.forEach((l) => l());
}

export function onSessionChange(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}
