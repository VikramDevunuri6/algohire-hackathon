import { useState } from 'react';
import { api } from '../api';
import { Badge, Err, Section, fmt, useAction, useLoad } from './ui';

interface Cert { id: string; number: string; status: string; holderName: string; courseTitle: string; issuedAt: string; supersededById: string | null }

export function MyCertificates() {
  const certs = useLoad(() => api('GET', '/api/certificate/me/certificates'));
  const corrections = useLoad(() => api('GET', '/api/certificate/corrections'));
  const a = useAction();
  return (
    <>
      <Section title="My certificates">
        {a.view}
        <Err e={certs.error} />
        {(certs.data ?? []).map((c: Cert) => (
          <CertCard key={c.id} c={c} run={a.run} />
        ))}
        {certs.data?.length === 0 && <p>No certificates yet.</p>}
      </Section>
      <Section title="My correction requests">
        <table>
          <thead><tr><th>Requested name</th><th>Status</th><th>Decision</th><th>When</th></tr></thead>
          <tbody>
            {(corrections.data ?? []).map((c: { id: string; requestedName: string; status: string; decisionReason: string | null; createdAt: string }) => (
              <tr key={c.id}><td>{c.requestedName}</td><td><Badge s={c.status} /></td><td>{c.decisionReason}</td><td>{fmt(c.createdAt)}</td></tr>
            ))}
          </tbody>
        </table>
      </Section>
    </>
  );
}

function CertCard({ c, run }: { c: Cert; run: (fn: () => Promise<unknown>, ok?: string) => Promise<boolean> }) {
  const delivery = useLoad(() => api('GET', `/api/notification/certificates/${c.id}/delivery`).catch(() => null), [c.id]);
  const [name, setName] = useState('');
  const [reason, setReason] = useState('');
  const [open, setOpen] = useState(false);
  return (
    <div style={{ borderTop: '1px solid #eee', padding: '8px 0' }}>
      <b>{c.courseTitle}</b> — {c.holderName} <Badge s={c.status} />
      <div>
        Number <a href={`/verify/${c.number}`}>{c.number}</a> · issued {fmt(c.issuedAt)}
        {delivery.data && (
          <> · message: <Badge s={delivery.data.delivery.state} /> {delivery.data.delivery.deliveredChannel && `via ${delivery.data.delivery.deliveredChannel}`}</>
        )}
      </div>
      <div className="row">
        {c.status !== 'PENDING' && (
          <button
            onClick={() =>
              void run(async () => {
                const l = await api('POST', `/api/certificate/certificates/${c.id}/download-link`);
                window.open(`/api/certificate/downloads/${l.token}`, '_blank');
              })
            }
          >
            Download PDF
          </button>
        )}
        {c.status === 'ACTIVE' && <button onClick={() => setOpen(!open)}>Request a correction</button>}
      </div>
      {open && (
        <div className="row">
          <input placeholder="Correct name" value={name} onChange={(e) => setName(e.target.value)} />
          <input placeholder="What is wrong" value={reason} onChange={(e) => setReason(e.target.value)} size={30} />
          <button
            onClick={() =>
              void run(() => api('POST', `/api/certificate/certificates/${c.id}/corrections`, { requestedName: name, reason }), 'Request sent to the state office').then((ok) => ok && setOpen(false))
            }
          >
            Send
          </button>
        </div>
      )}
    </div>
  );
}
