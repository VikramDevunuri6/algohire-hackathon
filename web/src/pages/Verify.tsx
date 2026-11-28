import { useEffect, useState } from 'react';
import { errMsg } from '../api';
import { Badge } from './ui';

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

  return (
    <section>
      <h2>Verify a certificate</h2>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void check(number);
        }}
      >
        <input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="SP-2026-XXXX-XXXX-XXXX" size={28} />
        <button>Check</button>
      </form>
      {error && <p className="error">{error}</p>}
      {result && (
        <div>
          <h3>
            {result.number} <Badge s={result.status} />
          </h3>
          <p>{EXPLAIN[result.status] ?? result.status}</p>
          {result.certificate && (
            <table>
              <tbody>
                <tr><th>Holder</th><td>{result.certificate.holderName}</td></tr>
                <tr><th>Course</th><td>{result.certificate.courseTitle}</td></tr>
                <tr><th>Issued</th><td>{result.certificate.issuedAt.slice(0, 10)}</td></tr>
              </tbody>
            </table>
          )}
          {result.replacedBy && (
            <p>
              Replaced by <a href={`/verify/${result.replacedBy}`}>{result.replacedBy}</a>
            </p>
          )}
          {result.retryAfterSeconds && <p><small>Retry in about {result.retryAfterSeconds}s.</small></p>}
          {result.dataAsOf && <p><small>Data confirmed current as of {new Date(result.dataAsOf).toLocaleString()}</small></p>}
        </div>
      )}
    </section>
  );
}

