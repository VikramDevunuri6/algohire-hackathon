import { useState } from 'react';
import { api } from '../api';
import { Badge, BatchLabel, Err, Section, fmt, short, stageLabel, useAction, useBatchIndex, useLoad } from './ui';

const EXAMPLE_RULES = JSON.stringify(
  {
    minAttendancePct: 75,
    components: [
      { key: 'theory', label: 'Theory', maxMarks: 100, minMarks: 40, required: true },
      { key: 'practical', label: 'Practical', maxMarks: 100, minMarks: 50, required: true },
    ],
  },
  null,
  2,
);

function parseJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Rules must be valid JSON');
  }
}

export function Courses() {
  const courses = useLoad(() => api('GET', '/api/intake/courses'));
  const [selected, setSelected] = useState<string>();
  const [code, setCode] = useState('');
  const [title, setTitle] = useState('');
  const [rules, setRules] = useState(EXAMPLE_RULES);
  const a = useAction();
  return (
    <>
      <Section title="Courses">
        <Err e={courses.error} />
        <table>
          <thead><tr><th>Code</th><th>Title</th><th>Current rules</th><th></th></tr></thead>
          <tbody>
            {(courses.data ?? []).map((c: { id: string; code: string; title: string; rule_version: number }) => (
              <tr key={c.id}>
                <td>{c.code}</td>
                <td>{c.title}</td>
                <td>v{c.rule_version}</td>
                <td><button onClick={() => setSelected(c.id)}>Rules…</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
      {selected && <RuleEditor courseId={selected} key={selected} />}
      <Section title="New course">
        <div className="row">
          <input placeholder="CODE-101" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} />
          <input placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>
        <textarea rows={10} value={rules} onChange={(e) => setRules(e.target.value)} />
        <button disabled={a.busy} onClick={() => void a.run(() => api('POST', '/api/intake/courses', { code, title, rules: parseJson(rules) }), 'Course created')}>
          Create course
        </button>
        {a.view}
      </Section>
    </>
  );
}

function RuleEditor({ courseId }: { courseId: string }) {
  const versions = useLoad(() => api('GET', `/api/intake/courses/${courseId}/rules`), [courseId]);
  const [text, setText] = useState<string>();
  const [note, setNote] = useState('');
  const a = useAction();
  const latest = versions.data?.[0];
  const value = text ?? (latest ? JSON.stringify(latest.rules, null, 2) : '');
  return (
    <Section title="Qualifying rules (every change is a new version; decided batches keep theirs)">
      <Err e={versions.error} />
      <textarea rows={12} value={value} onChange={(e) => setText(e.target.value)} />
      <div className="row">
        <input placeholder="What changed and why" value={note} onChange={(e) => setNote(e.target.value)} size={40} />
        <button disabled={a.busy} onClick={() => void a.run(() => api('POST', `/api/intake/courses/${courseId}/rules`, { rules: parseJson(value), note: note || undefined }), 'New rule version saved')}>
          Save as new version
        </button>
      </div>
      {a.view}
      <table>
        <thead><tr><th>Version</th><th>By</th><th>When</th><th>Note</th></tr></thead>
        <tbody>
          {(versions.data ?? []).map((v: { id: string; version: number; createdBy: string; createdAt: string; note: string | null }) => (
            <tr key={v.id}><td>v{v.version}</td><td>{v.createdBy}</td><td>{fmt(v.createdAt)}</td><td>{v.note}</td></tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}

export function Stuck() {
  const batches = useBatchIndex();
  const wf = useLoad(() => api('GET', '/api/workflow/stuck'));
  const cert = useLoad(() => api('GET', '/api/certificate/stuck'));
  const notif = useLoad(() => api('GET', '/api/notification/stuck'));
  const hooks = useLoad(() => api('GET', '/api/partners/webhooks?status=DEAD'));
  const a = useAction();
  return (
    <>
      {a.view}
      <Section title="Approvals overdue or escalated">
        <Err e={wf.error} />
        <table>
          <thead><tr><th>Stage</th><th>Batch</th><th>Course</th><th>Assigned</th><th>Due</th><th>Escalated</th></tr></thead>
          <tbody>
            {(wf.data ?? []).map((s: { id: string; stage_type: string; batch_id: string; course_title: string; assigned_to: string; due_at: string; escalated_at: string | null }) => (
              <tr key={s.id}>
                <td><a href={`#/stage/${s.id}`}>{stageLabel(s.stage_type)}</a></td>
                <td><BatchLabel id={s.batch_id} info={batches.byId.get(s.batch_id)} /></td>
                <td>{s.course_title}</td>
                <td>{s.assigned_to}</td>
                <td>{fmt(s.due_at)}</td>
                <td>{fmt(s.escalated_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
      <Section title="Certificate generation failing or slow">
        <Err e={cert.error} />
        <table>
          <thead><tr><th>Number</th><th>Status</th><th>Attempts</th><th>Last error</th></tr></thead>
          <tbody>
            {(cert.data ?? []).map((j: { certificate_id: string; number: string; status: string; attempts: number; last_error: string }) => (
              <tr key={j.certificate_id}><td>{j.number}</td><td><Badge s={j.status} /></td><td>{j.attempts}</td><td>{j.last_error}</td></tr>
            ))}
          </tbody>
        </table>
      </Section>
      <Section title="Messages not delivered">
        <Err e={notif.error} />
        <table>
          <thead><tr><th>Certificate</th><th>State</th><th>WA/SMS attempts</th><th>Last error</th><th></th></tr></thead>
          <tbody>
            {(notif.data?.deliveries ?? []).map((d: { id: string; certificate_number: string; state: string; wa_attempts: number; sms_attempts: number; last_error: string }) => (
              <tr key={d.id}>
                <td>{d.certificate_number}</td>
                <td><Badge s={d.state} /></td>
                <td>{d.wa_attempts}/{d.sms_attempts}</td>
                <td>{d.last_error}</td>
                <td>{d.state === 'EXHAUSTED' && <button onClick={() => void a.run(() => api('POST', `/api/notification/deliveries/${d.id}/resend`), 'Resend scheduled')}>Resend</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <h4>Provider anomalies</h4>
        <ul>
          {(notif.data?.anomalies ?? []).map((x: { id: string; kind: string; detail: string; createdAt: string }) => (
            <li key={x.id}>{fmt(x.createdAt)} <b>{x.kind}</b> {x.detail}</li>
          ))}
        </ul>
      </Section>
      <Section title="Partner webhooks that gave up">
        <Err e={hooks.error} />
        <table>
          <thead><tr><th>Partner</th><th>Event</th><th>Attempts</th><th>Last error</th><th></th></tr></thead>
          <tbody>
            {(hooks.data ?? []).map((j: { id: string; partnerId: string; eventId: string; attempts: number; lastError: string }) => (
              <tr key={j.id}>
                <td>{short(j.partnerId)}</td>
                <td>{short(j.eventId)}</td>
                <td>{j.attempts}</td>
                <td>{j.lastError}</td>
                <td><button onClick={() => void a.run(() => api('POST', `/api/partners/webhooks/${j.id}/redeliver`), 'Redelivery scheduled')}>Redeliver</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </>
  );
}

export function Corrections() {
  const list = useLoad(() => api('GET', '/api/certificate/corrections?status=PENDING'));
  const a = useAction();
  const decide = (id: string, approve: boolean) => {
    const reason = prompt(approve ? 'Reason for approving (e.g. matches ID document)' : 'Reason for rejecting');
    if (reason) void a.run(() => api('POST', `/api/certificate/corrections/${id}/decision`, { approve, reason }), approve ? 'Approved: replacement certificate is being generated' : 'Rejected');
  };
  return (
    <Section title="Correction requests">
      {a.view}
      <Err e={list.error} />
      <table>
        <thead><tr><th>Certificate</th><th>Current name</th><th>Requested</th><th>Reason</th><th>Requested at</th><th></th></tr></thead>
        <tbody>
          {(list.data ?? []).map((c: { id: string; certificateId: string; currentName: string; requestedName: string; reason: string; createdAt: string }) => (
            <tr key={c.id}>
              <td>{short(c.certificateId)}</td>
              <td>{c.currentName}</td>
              <td><b>{c.requestedName}</b></td>
              <td>{c.reason}</td>
              <td>{fmt(c.createdAt)}</td>
              <td>
                <button onClick={() => decide(c.id, true)}>Approve</button>
                <button onClick={() => decide(c.id, false)}>Reject</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {list.data?.length === 0 && <p>No pending requests.</p>}
    </Section>
  );
}

export function Partners() {
  const list = useLoad(() => api('GET', '/api/partners/'));
  const [name, setName] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('http://providers:4000/partner-portal/demo-portal/webhooks');
  const [secret, setSecret] = useState<string>();
  const a = useAction();
  return (
    <>
      <Section title="New partner portal">
        <div className="row">
          <input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
          <input placeholder="https://portal.example.com/skillpass-webhook" value={webhookUrl} onChange={(e) => setWebhookUrl(e.target.value)} size={50} />
          <button
            disabled={a.busy}
            onClick={() =>
              void a.run(async () => {
                const r = await api('POST', '/api/partners/', { name, webhookUrl: webhookUrl || undefined });
                setSecret(`Webhook signing secret for ${r.name} (shown once): ${r.webhookSecret}`);
              })
            }
          >
            Create
          </button>
        </div>
        {secret && <p className="ok"><code>{secret}</code></p>}
        {a.view}
      </Section>
      <Section title="Partners and API keys">
        <Err e={list.error} />
        <table>
          <thead><tr><th>Name</th><th>Webhook</th><th>Keys</th><th></th></tr></thead>
          <tbody>
            {(list.data ?? []).map((p: { id: string; name: string; webhookUrl: string | null; keys: { keyId: string; status: string; ratePerSec: number; burst: number }[] }) => (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td><small>{p.webhookUrl}</small></td>
                <td>
                  {p.keys.map((k) => (
                    <div key={k.keyId}>
                      {k.keyId} <Badge s={k.status} /> <small>{k.ratePerSec}/s, burst {k.burst}</small>{' '}
                      {k.status === 'ACTIVE' && <button onClick={() => void a.run(() => api('DELETE', `/api/partners/${p.id}/keys/${k.keyId}`), 'Key revoked')}>Revoke</button>}
                    </div>
                  ))}
                </td>
                <td>
                  <button
                    onClick={() =>
                      void a.run(async () => {
                        const k = await api('POST', `/api/partners/${p.id}/keys`, {});
                        setSecret(`API key for ${p.name} (shown once): ${k.apiKey}`);
                      })
                    }
                  >
                    Issue key
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </>
  );
}
