import { useState } from 'react';
import { api } from '../api';
import { getSession } from '../auth';
import { Badge, BatchLabel, Err, Section, batchRef, fmt, stageLabel, useAction, useBatchIndex, useLoad } from './ui';

interface QueueRow { id: string; batch_id: string; revision_no: number; stage_type: string; centre_id: string; course_title: string; candidate_count: number; qualified_count: number; rule_version: number; due_at: string; votes?: number; quorum: number; on_behalf_of?: string | null; assigned_to?: string | null; escalated_at?: string | null }

export function Queue() {
  const q = useLoad(() => api('GET', '/api/workflow/queue'));
  const batches = useBatchIndex();
  return (
    <Section title="Waiting for me">
      <Err e={q.error} />
      <table className="list">
        <thead><tr><th>Batch</th><th>Stage</th><th>Course</th><th>Centre</th><th>Qualified</th><th>Votes</th><th>Due</th><th></th></tr></thead>
        <tbody>
          {(q.data ?? []).map((s: QueueRow) => (
            <tr key={s.id}>
              <td><BatchLabel id={s.batch_id} info={batches.byId.get(s.batch_id)} revision={s.revision_no} /></td>
              <td>{stageLabel(s.stage_type)}</td>
              <td>{s.course_title} <small>(rules v{s.rule_version})</small></td>
              <td>{s.centre_id}</td>
              <td>{s.qualified_count}/{s.candidate_count}</td>
              <td>{s.votes ?? 0}/{s.quorum}</td>
              <td>{fmt(s.due_at)} {new Date(s.due_at) < new Date() && <Badge s="OVERDUE" />} {s.escalated_at && <Badge s="ESCALATED" />}</td>
              <td>
                <a className="button" href={`#/stage/${s.id}`}>Review</a>
                {s.on_behalf_of && <small> (can act for {s.on_behalf_of})</small>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {q.data?.length === 0 && <p>Nothing waiting.</p>}
    </Section>
  );
}

interface StageCand { candidateId: string; name: string; qualified: boolean; reasons: { criterion: string; passed: boolean; actual: string; required: string }[] }

export function Stage({ id }: { id: string }) {
  const user = getSession()!.user;
  const s = useLoad(() => api('GET', `/api/workflow/stages/${id}`), [id]);
  const batches = useBatchIndex();
  const delegations = useLoad(() => (user.role === 'DISTRICT_OFFICER' ? api('GET', '/api/workflow/delegations') : Promise.resolve([])));
  const [reason, setReason] = useState('');
  const [onBehalfOf, setOnBehalfOf] = useState('');
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const a = useAction();
  const now = new Date();
  const mine = (delegations.data ?? []).filter(
    (d: { delegateId: string; revokedAt: string | null; startsAt: string; endsAt: string }) => d.delegateId === user.sub && !d.revokedAt && new Date(d.startsAt) <= now && new Date(d.endsAt) > now,
  );
  const decide = (decision: string) =>
    a.run(
      () =>
        api('POST', `/api/workflow/stages/${id}/decisions`, {
          decision,
          reason: reason || undefined,
          onBehalfOf: onBehalfOf || undefined,
          overrides: decision === 'APPROVE' && Object.keys(overrides).length ? Object.entries(overrides).map(([candidateId, r]) => ({ candidateId, reason: r })) : undefined,
        }),
      `Recorded: ${decision}`,
    );
  if (s.error) return <Err e={s.error} />;
  if (!s.data) return null;
  const { stage, revision, candidates, votes } = s.data;
  const isStateReview = stage.stageType === 'STATE_REVIEW' && user.role === 'STATE';
  return (
    <Section
      title={
        <span className="page-title">
          {stageLabel(stage.stageType)}: <span className="ref big">{batchRef(batches.byId.get(stage.batchId)?.refNo)}</span> {batches.byId.get(stage.batchId)?.title ?? ''}
        </span>
      }
      actions={<Badge s={stage.status} />}
    >
      <p>
        Status <Badge s={stage.status} /> · quorum {stage.quorum} · due {fmt(stage.dueAt)} · course {revision?.courseTitle} · rules v{revision?.ruleVersion} ·{' '}
        <a href={`#/batch/${stage.batchId}`}>batch details</a>
      </p>
      <h4>Decisions so far</h4>
      <ul>
        {votes.map((v: { id: string; decision: string; actualActorName: string; actualActorId: string; representedOfficerId: string; createdAt: string; reason: string | null }) => (
          <li key={v.id}>
            <Badge s={v.decision} /> {v.actualActorName}
            {v.representedOfficerId !== v.actualActorId && ` on behalf of ${v.representedOfficerId}`} · {fmt(v.createdAt)} {v.reason && `“${v.reason}”`}
          </li>
        ))}
      </ul>
      <h4>Candidates</h4>
      <table>
        <thead><tr><th>Name</th><th>Qualifies</th><th>Failed criteria</th>{isStateReview && <th>Override (reason)</th>}</tr></thead>
        <tbody>
          {candidates.map((c: StageCand) => (
            <tr key={c.candidateId}>
              <td>{c.name}</td>
              <td>{c.qualified ? <Badge s="APPROVED" /> : <Badge s="REJECTED" />}</td>
              <td><small>{c.reasons.filter((r) => !r.passed).map((r) => `${r.criterion} ${r.actual} (needs ${r.required})`).join('; ')}</small></td>
              {isStateReview && (
                <td>
                  {!c.qualified && (
                    <>
                      <input
                        type="checkbox"
                        checked={c.candidateId in overrides}
                        onChange={(e) =>
                          setOverrides((o) => {
                            const n = { ...o };
                            if (e.target.checked) n[c.candidateId] = '';
                            else delete n[c.candidateId];
                            return n;
                          })
                        }
                      />
                      {c.candidateId in overrides && (
                        <input placeholder="reason (min 10 chars)" value={overrides[c.candidateId]} onChange={(e) => setOverrides((o) => ({ ...o, [c.candidateId]: e.target.value }))} />
                      )}
                    </>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {stage.status === 'OPEN' && (
        <div>
          <h4>Your decision</h4>
          {mine.length > 0 && (
            <label>
              Act as{' '}
              <select value={onBehalfOf} onChange={(e) => setOnBehalfOf(e.target.value)}>
                <option value="">myself</option>
                {mine.map((d: { id: string; delegatorId: string }) => (
                  <option key={d.id} value={d.delegatorId}>on behalf of {d.delegatorId}</option>
                ))}
              </select>
            </label>
          )}
          <textarea rows={2} placeholder="Reason (required to send back or reject)" value={reason} onChange={(e) => setReason(e.target.value)} />
          <div className="row">
            <button className="approve" disabled={a.busy} onClick={() => void decide('APPROVE')}>✓ Approve</button>
            <button className="return" disabled={a.busy} onClick={() => void decide('RETURN')}>↩ Send back</button>
            <button className="reject" disabled={a.busy} onClick={() => void decide('REJECT')}>✕ Reject</button>
          </div>
        </div>
      )}
      {a.view}
    </Section>
  );
}

export function Delegations() {
  const user = getSession()!.user;
  const list = useLoad(() => api('GET', '/api/workflow/delegations'));
  const officers = useLoad(() => api('GET', '/api/workflow/officers'));
  const [delegateId, setDelegateId] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const a = useAction();
  return (
    <>
      {user.role === 'DISTRICT_OFFICER' && (
        <Section title="Hand my queue to a colleague while I am away">
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              void a.run(() => api('POST', '/api/workflow/delegations', { delegateId, endsAt: new Date(endsAt).toISOString() }), 'Delegation created');
            }}
          >
            <select value={delegateId} onChange={(e) => setDelegateId(e.target.value)}>
              <option value="">— colleague —</option>
              {(officers.data ?? [])
                .filter((o: { userId: string }) => o.userId !== user.sub)
                .map((o: { userId: string; name: string; districtId: string }) => (
                  <option key={o.userId} value={o.userId}>{o.name} ({o.districtId})</option>
                ))}
            </select>
            <label>until <input type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} /></label>
            <button disabled={a.busy || !delegateId || !endsAt}>Delegate</button>
          </form>
        </Section>
      )}
      <Section title="Delegations">
        {a.view}
        <Err e={list.error} />
        <table>
          <thead><tr><th>From</th><th>To</th><th>District</th><th>Window</th><th>Status</th><th></th></tr></thead>
          <tbody>
            {(list.data ?? []).map((d: { id: string; delegatorId: string; delegateId: string; districtId: string; startsAt: string; endsAt: string; revokedAt: string | null }) => {
              const active = !d.revokedAt && new Date(d.endsAt) > new Date();
              return (
                <tr key={d.id}>
                  <td>{d.delegatorId}</td>
                  <td>{d.delegateId}</td>
                  <td>{d.districtId}</td>
                  <td>{fmt(d.startsAt)} → {fmt(d.endsAt)}</td>
                  <td>{d.revokedAt ? <Badge s="REVOKED" /> : active ? <Badge s="ACTIVE" /> : <Badge s="EXPIRED" />}</td>
                  <td>{active && (user.role === 'STATE' || user.sub === d.delegatorId) && <button onClick={() => void a.run(() => api('DELETE', `/api/workflow/delegations/${d.id}`), 'Revoked')}>Revoke</button>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Section>
    </>
  );
}
