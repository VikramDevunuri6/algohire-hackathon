import { useState } from 'react';
import { api } from '../api';
import { getSession } from '../auth';
import { Badge, Err, Section, fmt, short, useAction, useLoad } from './ui';

export function Batches() {
  const user = getSession()!.user;
  const batches = useLoad(() => api('GET', '/api/intake/batches'));
  const courses = useLoad(() => api('GET', '/api/intake/courses'));
  const [courseId, setCourseId] = useState('');
  const [title, setTitle] = useState('');
  const a = useAction();
  return (
    <>
      {user.role === 'CENTRE' && (
        <Section title="New batch">
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              void a.run(async () => {
                const b = await api('POST', '/api/intake/batches', { courseId, title });
                location.hash = `#/batch/${b.id}`;
              });
            }}
          >
            <select value={courseId} onChange={(e) => setCourseId(e.target.value)}>
              <option value="">— course —</option>
              {(courses.data ?? []).map((c: { id: string; code: string; title: string; rule_version: number }) => (
                <option key={c.id} value={c.id}>
                  {c.code} · {c.title} (rules v{c.rule_version})
                </option>
              ))}
            </select>
            <input placeholder="Batch title" value={title} onChange={(e) => setTitle(e.target.value)} />
            <button disabled={a.busy || !courseId}>Create</button>
          </form>
          {a.view}
        </Section>
      )}
      <Section title="Batches">
        <Err e={batches.error} />
        <table>
          <thead>
            <tr><th>Title</th><th>Centre</th><th>District</th><th>Status</th><th>Revision</th><th>Updated</th></tr>
          </thead>
          <tbody>
            {(batches.data ?? []).map((b: { id: string; title: string; centreId: string; districtId: string; status: string; currentRevision: number; updatedAt: string }) => (
              <tr key={b.id}>
                <td><a href={`#/batch/${b.id}`}>{b.title}</a> <small>{short(b.id)}</small></td>
                <td>{b.centreId}</td>
                <td>{b.districtId}</td>
                <td><Badge s={b.status} /></td>
                <td>{b.currentRevision}</td>
                <td>{fmt(b.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </>
  );
}

interface RowError { row: number; field: string; message: string }
interface Cand { rowNo: number; candidateId: string; name: string; attendancePct: number; marks: Record<string, number | null>; qualified?: boolean; reasons?: { criterion: string; required: string; actual: string; passed: boolean }[]; alreadyCertified: boolean }

export function Batch({ id }: { id: string }) {
  const user = getSession()!.user;
  const b = useLoad(() => api('GET', `/api/intake/batches/${id}`), [id]);
  const issuance = useLoad(() => api('GET', `/api/certificate/batches/${id}/issuance`).catch(() => null), [id]);
  const history = useLoad(() => api('GET', `/api/workflow/batches/${id}/history`).catch(() => null), [id]);
  const [csv, setCsv] = useState('');
  const [rowErrors, setRowErrors] = useState<RowError[]>([]);
  const a = useAction();
  const isOwner = user.role === 'CENTRE';
  const current = b.data?.current;

  const upload = () =>
    a.run(async () => {
      setRowErrors([]);
      try {
        const r = await api('POST', `/api/intake/batches/${id}/candidates`, csv, { csv: true });
        a.setMsg({ ok: true, text: `Saved ${r.saved} candidates` });
      } catch (e) {
        const details = (e as { details?: { errors?: RowError[] } }).details;
        if (details?.errors) setRowErrors(details.errors);
        throw e;
      }
    });

  return (
    <>
      <Err e={b.error} />
      {b.data && (
        <Section title={`Batch: ${b.data.batch.title}`}>
          <p>
            Status <Badge s={b.data.batch.status} /> · centre {b.data.batch.centreId} · district {b.data.batch.districtId} · revision {current.revisionNo} ·{' '}
            rules v{current.ruleVersion.version} {current.preview ? '(preview: fixed when submitted)' : '(fixed at submission)'}
          </p>
          {current.decisionReason && <p>Decision reason: <b>{current.decisionReason}</b></p>}
          <p>
            Revisions:{' '}
            {b.data.revisions.map((r: { revisionNo: number; status: string }) => (
              <span key={r.revisionNo}>
                #{r.revisionNo} <Badge s={r.status} />{' '}
              </span>
            ))}
          </p>
          {isOwner && current.status === 'DRAFT' && (
            <div>
              <h4>Upload candidates (CSV)</h4>
              <small>Header: id_type,id_number,name,phone,date_of_birth,attendance_pct,&lt;component keys…&gt; (e.g. theory,practical)</small>
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  if (f) setCsv(await f.text());
                }}
              />
              <textarea rows={6} value={csv} onChange={(e) => setCsv(e.target.value)} placeholder="or paste CSV here" />
              <div className="row">
                <button disabled={a.busy || !csv} onClick={() => void upload()}>Upload</button>
                <button disabled={a.busy || current.candidates.length === 0} onClick={() => void a.run(() => api('POST', `/api/intake/batches/${id}/submit`), 'Submitted for approval')}>
                  Submit for approval
                </button>
              </div>
            </div>
          )}
          {isOwner && current.status === 'RETURNED' && (
            <button disabled={a.busy} onClick={() => void a.run(() => api('POST', `/api/intake/batches/${id}/revisions`), 'New revision created: fix and resubmit')}>
              Create new revision to fix and resubmit
            </button>
          )}
          {a.view}
          {rowErrors.length > 0 && (
            <table>
              <thead><tr><th>Row</th><th>Field</th><th>Problem</th></tr></thead>
              <tbody>
                {rowErrors.map((r, i) => (
                  <tr key={i} className="error"><td>{r.row || 'file'}</td><td>{r.field}</td><td>{r.message}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          <h4>Candidates ({current.candidates.length})</h4>
          <table>
            <thead><tr><th>#</th><th>Name</th><th>Attendance</th><th>Marks</th><th>Qualifies</th><th>Why</th></tr></thead>
            <tbody>
              {current.candidates.map((c: Cand) => (
                <tr key={c.candidateId}>
                  <td>{c.rowNo}</td>
                  <td>{c.name} {c.alreadyCertified && <Badge s="ALREADY_CERTIFIED" />}</td>
                  <td>{c.attendancePct}%</td>
                  <td>{Object.entries(c.marks).map(([k, v]) => `${k}: ${v ?? 'AB'}`).join(', ')}</td>
                  <td>{c.qualified ? <Badge s="APPROVED" /> : <Badge s="REJECTED" />}</td>
                  <td><small>{(c.reasons ?? []).filter((r) => !r.passed).map((r) => `${r.criterion} ${r.actual} (needs ${r.required})`).join('; ')}</small></td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}
      {history.data && <History h={history.data} />}
      {issuance.data && issuance.data.outcomes.length > 0 && <Issuance data={issuance.data} canRevoke={user.role === 'STATE'} />}
    </>
  );
}

function History({ h }: { h: { stages: { id: string; stageType: string; status: string; revisionNo: number; dueAt: string; assignedTo: string | null; escalatedAt: string | null }[]; votes: { id: string; stageId: string; decision: string; actualActorName: string; representedOfficerId: string; actualActorId: string; reason: string | null; ruleVersion: number; createdAt: string }[] } }) {
  return (
    <Section title="Approval history">
      <table>
        <thead><tr><th>Rev</th><th>Stage</th><th>Status</th><th>Assigned</th><th>Due</th><th>Decisions</th></tr></thead>
        <tbody>
          {h.stages.map((s) => (
            <tr key={s.id}>
              <td>{s.revisionNo}</td>
              <td>{s.stageType}</td>
              <td><Badge s={s.status} /> {s.escalatedAt && <Badge s="ESCALATED" />}</td>
              <td>{s.assignedTo}</td>
              <td>{fmt(s.dueAt)}</td>
              <td>
                {h.votes.filter((v) => v.stageId === s.id).map((v) => (
                  <div key={v.id}>
                    <Badge s={v.decision} /> {v.actualActorName}
                    {v.representedOfficerId !== v.actualActorId && ` (for ${v.representedOfficerId})`} · rules v{v.ruleVersion} · {fmt(v.createdAt)}
                    {v.reason && <> — “{v.reason}”</>}
                  </div>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}

function Issuance({ data, canRevoke }: { data: { summary: Record<string, number>; certificates: { id: string; number: string; holderName: string; status: string; override: { reason: string } | null; job: { status: string; attempts: number } | null }[] }; canRevoke: boolean }) {
  const a = useAction();
  return (
    <Section title="Certificates">
      <p>
        Issued {data.summary.issued} · active {data.summary.active} · pending {data.summary.pending} · skipped {data.summary.skipped}
      </p>
      {a.view}
      <table>
        <thead><tr><th>Number</th><th>Holder</th><th>Status</th><th>Job</th><th></th></tr></thead>
        <tbody>
          {data.certificates.map((c) => (
            <tr key={c.id}>
              <td><a href={`/verify/${c.number}`}>{c.number}</a></td>
              <td>{c.holderName} {c.override && <small>(override: {c.override.reason})</small>}</td>
              <td><Badge s={c.status} /></td>
              <td>{c.job && `${c.job.status} (${c.job.attempts})`}</td>
              <td>
                {canRevoke && c.status === 'ACTIVE' && (
                  <button
                    onClick={() => {
                      const reason = prompt('Reason for cancelling this certificate?');
                      if (reason) void a.run(() => api('POST', `/api/certificate/certificates/${c.id}/revoke`, { reason }), `Revoked ${c.number}`);
                    }}
                  >
                    Revoke
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}
