import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, errMsg } from '../api';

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

const pretty = (s: string) => s.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());
export const Badge = ({ s }: { s?: string | null }) => (s ? <span className={`badge ${s}`}>{pretty(s)}</span> : null);
export const Err = ({ e }: { e?: string }) => (e ? <p className="error">{e}</p> : null);
export const Section = ({ title, children, actions }: { title: ReactNode; children: ReactNode; actions?: ReactNode }) => (
  <section>
    <div className="section-head">
      <h3>{title}</h3>
      {actions}
    </div>
    {children}
  </section>
);
export const fmt = (d?: string | null) => (d ? new Date(d).toLocaleString() : '');
export const short = (id?: string | null) => (id ? id.slice(0, 8) : '');

/** "B-0007": the human-friendly batch reference (the UUID stays in the URL only). */
export const batchRef = (refNo?: number | null) => (refNo ? `B-${String(refNo).padStart(4, '0')}` : 'B-????');

export interface BatchInfo { id: string; refNo: number; title: string; courseCode: string; courseTitle: string; centreId: string; districtId: string; status: string; currentRevision: number; updatedAt: string; createdAt: string }

/** Batches visible to the current user, indexed by id (for screens that only know the batch id). */
export function useBatchIndex() {
  const batches = useLoad<BatchInfo[]>(() => api('GET', '/api/intake/batches').catch(() => []));
  const byId = new Map((batches.data ?? []).map((b) => [b.id, b]));
  return { list: batches.data, byId, error: batches.error };
}

/** Reference number + name, always together, always linking to the batch. */
export function BatchLabel({ id, info, revision }: { id: string; info?: Pick<BatchInfo, 'refNo' | 'title' | 'courseTitle'>; revision?: number }) {
  return (
    <a className="batch-label" href={`#/batch/${id}`}>
      <span className="ref">{info ? batchRef(info.refNo) : `#${short(id)}`}</span>
      <span className="name">{info?.title ?? 'Batch'}</span>
      {revision !== undefined && revision > 1 && <span className="rev">revision {revision}</span>}
    </a>
  );
}

const STAGE_LABELS: Record<string, string> = { DISTRICT_REVIEW: 'District review', QUALITY_REVIEW: 'Quality review', STATE_REVIEW: 'State final approval' };
export const stageLabel = (s?: string | null) => (s ? (STAGE_LABELS[s] ?? s) : '');

/** Certificate numbers in a readable monospace with a copy button. */
export function CertNo({ n, link = true }: { n: string; link?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="certno">
      {link ? <a href={`/verify/${n}`}>{n}</a> : n}
      <button
        type="button"
        className="copy"
        title="Copy number"
        onClick={() => {
          void navigator.clipboard?.writeText(n);
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }}
      >
        {copied ? '✓' : 'copy'}
      </button>
    </span>
  );
}

/**
 * Downloads a certificate PDF: asks the certificate service for a 5-minute signed link (it checks
 * the caller may see this certificate), then navigates to it; the response is an attachment.
 */
export async function downloadCertificatePdf(certificateId: string) {
  const { token } = await api('POST', `/api/certificate/certificates/${certificateId}/download-link`);
  const a = document.createElement('a');
  a.href = `/api/certificate/downloads/${token}`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
