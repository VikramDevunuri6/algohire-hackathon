import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { errMsg } from '../api';

/** Loaders of the views on screen; live updates call all of them. */
export const reloaders = new Set<() => void>();

/** Loads data on mount and whenever live updates arrive. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string>();
  const loadRef = useRef(load);
  loadRef.current = load;
  const reload = useCallback(() => {
    loadRef
      .current()
      .then((d) => {
        setData(d);
        setError(undefined);
      })
      .catch((e) => setError(errMsg(e)));
  }, []);
  useEffect(() => {
    reload();
    reloaders.add(reload);
    return () => {
      reloaders.delete(reload);
    };
  }, deps);
  return { data, error, reload };
}

/** Runs an action, showing its error or success message. */
export function useAction() {
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, success?: string) => {
    setBusy(true);
    setMsg(undefined);
    try {
      await fn();
      if (success) setMsg({ ok: true, text: success });
      reloaders.forEach((r) => r());
      return true;
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) });
      return false;
    } finally {
      setBusy(false);
    }
  };
  const view = msg ? <p className={msg.ok ? 'ok' : 'error'}>{msg.text}</p> : null;
  return { run, busy, view, setMsg };
}

export const Badge = ({ s }: { s?: string | null }) => (s ? <span className={`badge ${s}`}>{s}</span> : null);
export const Err = ({ e }: { e?: string }) => (e ? <p className="error">{e}</p> : null);
export const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section>
    <h3>{title}</h3>
    {children}
  </section>
);
export const fmt = (d?: string | null) => (d ? new Date(d).toLocaleString() : '');
export const short = (id?: string | null) => (id ? id.slice(0, 8) : '');
