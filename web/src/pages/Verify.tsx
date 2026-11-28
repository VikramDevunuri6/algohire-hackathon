import { useEffect, useState } from 'react';
import { errMsg } from '../api';

interface Result {
  number: string;
  status: string;
  certificate?: { holderName: string; courseTitle: string; issuedAt: string };
  replacedBy?: string;
  retryAfterSeconds?: number;
  dataAsOf?: string;
}

const EXPLAIN: Record<string, string> = {
  VALID: 'This certificate is genuine and currently valid.',
  REVOKED: 'This certificate has been cancelled and is NOT valid.',
  SUPERSEDED: 'This certificate was replaced by a corrected one and is no longer valid.',
  NOT_FOUND: 'No certificate with this number exists.',
  UNVERIFIABLE: 'We cannot confirm this certificate right now. Please try again shortly.',
  INVALID_FORMAT: 'That is not a valid certificate number (format SP-YYYY-XXXX-XXXX-XXXX).',
};

/** Public check: no login. Reached by the form or by scanning the QR (/verify/<number>). */
export function Verify({ initial }: { initial?: string }) {
  const [number, setNumber] = useState(initial ?? '');
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState<string>();

  const check = async (n: string) => {
    setError(undefined);
    setResult(undefined);
    try {
      const res = await fetch(`/api/verify/${encodeURIComponent(n.trim().toUpperCase())}`);
      const body = await res.json();
      if (res.status === 429) throw new Error('Too many checks; please wait a moment.');
      setResult(body as Result);
    } catch (e) {
      setError(errMsg(e));
    }
  };
  useEffect(() => {
    if (initial) void check(initial);
  }, [initial]);

  const icon: Record<string, string> = { VALID: '✓', REVOKED: '✕', SUPERSEDED: '↻', NOT_FOUND: '?', UNVERIFIABLE: '…', INVALID_FORMAT: '!' };
  const title: Record<string, string> = { VALID: 'Genuine certificate', REVOKED: 'Certificate cancelled', SUPERSEDED: 'Certificate replaced', NOT_FOUND: 'Not found', UNVERIFIABLE: 'Cannot confirm right now', INVALID_FORMAT: 'Invalid number' };

  return (
    <section className="verify-card">
      <div className="card-eyebrow">Public verification · no login needed</div>
      <h2>Verify a certificate</h2>
      <p className="muted">Enter the number printed on the certificate, or scan its QR code.</p>
      <form
        className="verify-form"
        onSubmit={(e) => {
          e.preventDefault();
          void check(number);
        }}
      >
        <input className="input-lg mono" value={number} onChange={(e) => setNumber(e.target.value)} placeholder="SP-2026-XXXX-XXXX-XXXX" aria-label="Certificate number" />
        <button className="btn-primary btn-lg" disabled={!number.trim()}>Verify</button>
      </form>
      {error && <p className="error">{error}</p>}
      {result && (
        <div className={`verify-result ${result.status}`}>
          <div className="verify-icon">{icon[result.status] ?? '•'}</div>
          <div className="verify-body">
            <div className="verify-title">{title[result.status] ?? result.status}</div>
            <div className="verify-number mono">{result.number}</div>
            <p>{EXPLAIN[result.status] ?? result.status}</p>
            {result.certificate && (
              <dl className="facts compact">
                <div><dt>Holder</dt><dd>{result.certificate.holderName}</dd></div>
                <div><dt>Course</dt><dd>{result.certificate.courseTitle}</dd></div>
                <div><dt>Issued</dt><dd>{result.certificate.issuedAt.slice(0, 10)}</dd></div>
              </dl>
            )}
            {result.replacedBy && (
              <p>
                Replaced by <a className="mono" href={`/verify/${result.replacedBy}`}>{result.replacedBy}</a>
              </p>
            )}
            {result.retryAfterSeconds && <small>Retry in about {result.retryAfterSeconds}s.</small>}
            {result.dataAsOf && <small className="block">Checked against live records · {new Date(result.dataAsOf).toLocaleString()}</small>}
          </div>
        </div>
      )}
    </section>
  );
}
