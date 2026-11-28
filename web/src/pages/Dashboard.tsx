import type { ReactNode } from 'react';
import { api } from '../api';
import { getSession } from '../auth';
import { Badge, BatchLabel, fmt, stageLabel, useBatchIndex, useLoad, type BatchInfo } from './ui';

/**
 * Role home pages: what needs my attention right now, as stat tiles (one number, a label,
 * a short hint) plus the list behind the most urgent tile. Each tile links to where the
 * work is done. Attention states carry a text chip, never colour alone.
 */

interface Tile {
  label: string;
  value: number | undefined;
  hint?: string;
  href?: string;
  attention?: boolean; // non-zero means someone should act
}

function StatTile({ t }: { t: Tile }) {
  const needs = t.attention && (t.value ?? 0) > 0;
  const body = (
    <>
      <div className="tile-label">{t.label}</div>
      <div className="tile-value">{t.value ?? '–'}</div>
      <div className="tile-foot">
        {needs ? <span className="chip attention">⚠ Needs attention</span> : t.attention ? <span className="chip clear">✓ All clear</span> : null}
        {t.hint && <span className="tile-hint">{t.hint}</span>}
      </div>
    </>
  );
  return t.href ? (
    <a className={`tile ${needs ? 'tile-attention' : ''}`} href={t.href}>{body}</a>
  ) : (
    <div className={`tile ${needs ? 'tile-attention' : ''}`}>{body}</div>
  );
}

function Tiles({ tiles }: { tiles: Tile[] }) {
  return <div className="tiles">{tiles.map((t) => <StatTile key={t.label} t={t} />)}</div>;
}

function PageHead({ title, subtitle, actions }: { title: string; subtitle: string; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        <p>{subtitle}</p>
      </div>
      {actions}
    </div>
  );
}

const count = (list: BatchInfo[] | undefined, ...statuses: string[]) => (list ? list.filter((b) => statuses.includes(b.status)).length : undefined);
const overdue = (rows: { due_at: string }[] | undefined) => (rows ? rows.filter((r) => new Date(r.due_at) < new Date()).length : undefined);

function RecentBatches({ list, title = 'Recent batches' }: { list?: BatchInfo[]; title?: string }) {
  return (
    <section>
      <div className="section-head"><h3>{title}</h3><a href="#/batches">All batches →</a></div>
      <table className="list">
        <thead><tr><th>Batch</th><th>Course</th><th>Centre</th><th>Status</th><th>Updated</th></tr></thead>
        <tbody>
          {(list ?? []).slice(0, 6).map((b) => (
            <tr key={b.id}>
              <td><BatchLabel id={b.id} info={b} revision={b.currentRevision} /></td>
              <td>{b.courseTitle}</td>
              <td>{b.centreId}</td>
              <td><Badge s={b.status} /></td>
              <td><small>{fmt(b.updatedAt)}</small></td>
            </tr>
          ))}
        </tbody>
      </table>
      {list?.length === 0 && <p className="empty">No batches yet.</p>}
    </section>
  );
}

interface QueueRow { id: string; batch_id: string; stage_type: string; course_title: string; due_at: string; votes?: number; quorum: number; on_behalf_of?: string | null; escalated_at?: string | null; revision_no: number }

function QueueList({ rows, title }: { rows?: QueueRow[]; title: string }) {
  const batches = useBatchIndex();
  return (
    <section>
      <div className="section-head"><h3>{title}</h3><a href="#/queue">Open queue →</a></div>
      <table className="list">
        <thead><tr><th>Batch</th><th>Stage</th><th>Approvals</th><th>Due</th><th></th></tr></thead>
        <tbody>
          {(rows ?? []).slice(0, 8).map((s) => (
            <tr key={s.id}>
              <td><BatchLabel id={s.batch_id} info={batches.byId.get(s.batch_id)} revision={s.revision_no} /></td>
              <td>{stageLabel(s.stage_type)}{s.on_behalf_of && <small> · as delegate</small>}</td>
              <td>{s.votes ?? 0}/{s.quorum}</td>
              <td>{fmt(s.due_at)} {new Date(s.due_at) < new Date() && <Badge s="OVERDUE" />} {s.escalated_at && <Badge s="ESCALATED" />}</td>
              <td className="actions"><a className="button primary" href={`#/stage/${s.id}`}>Review</a></td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows?.length === 0 && <p className="empty">Nothing is waiting for you.</p>}
    </section>
  );
}

function StateDashboard() {
  const batches = useBatchIndex();
  const queue = useLoad<QueueRow[]>(() => api('GET', '/api/workflow/queue'));
  const wfStuck = useLoad<unknown[]>(() => api('GET', '/api/workflow/stuck').catch(() => []));
  const certStuck = useLoad<unknown[]>(() => api('GET', '/api/certificate/stuck').catch(() => []));
  const notif = useLoad<{ deliveries: unknown[]; anomalies: unknown[] }>(() => api('GET', '/api/notification/stuck').catch(() => ({ deliveries: [], anomalies: [] })));
  const dead = useLoad<unknown[]>(() => api('GET', '/api/partners/webhooks?status=DEAD').catch(() => []));
  const corrections = useLoad<unknown[]>(() => api('GET', '/api/certificate/corrections?status=PENDING').catch(() => []));
  return (
    <>
      <PageHead title="State office" subtitle="Final approvals, exceptions and everything that is stuck across the programme." />
      <Tiles
        tiles={[
          { label: 'Final approvals waiting', value: queue.data?.length, hint: 'State review stage', href: '#/queue', attention: true },
          { label: 'Overdue or escalated stages', value: wfStuck.data?.length, hint: 'SLA breached anywhere', href: '#/stuck', attention: true },
          { label: 'Correction requests', value: corrections.data?.length, hint: 'Awaiting your decision', href: '#/corrections', attention: true },
          { label: 'Failed certificate jobs', value: certStuck.data?.length, hint: 'Issuance not completing', href: '#/stuck', attention: true },
          { label: 'Undelivered messages', value: notif.data?.deliveries.length, hint: `${notif.data?.anomalies.length ?? 0} provider anomalies`, href: '#/stuck', attention: true },
          { label: 'Dead partner webhooks', value: dead.data?.length, hint: 'Retries exhausted', href: '#/stuck', attention: true },
        ]}
      />
      <Tiles
        tiles={[
          { label: 'Batches in review', value: count(batches.list, 'IN_REVIEW'), href: '#/batches' },
          { label: 'Returned to centres', value: count(batches.list, 'RETURNED'), href: '#/batches' },
          { label: 'Approved batches', value: count(batches.list, 'APPROVED'), href: '#/batches' },
          { label: 'Rejected batches', value: count(batches.list, 'REJECTED'), href: '#/batches' },
        ]}
      />
      <QueueList rows={queue.data} title="Final approvals waiting for you" />
      <RecentBatches list={batches.list} />
    </>
  );
}

function OfficerDashboard() {
  const user = getSession()!.user;
  const batches = useBatchIndex();
  const queue = useLoad<QueueRow[]>(() => api('GET', '/api/workflow/queue'));
  const delegations = useLoad<{ delegatorId: string; delegateId: string; revokedAt: string | null; startsAt: string; endsAt: string }[]>(() => api('GET', '/api/workflow/delegations').catch(() => []));
  const now = new Date();
  const active = (delegations.data ?? []).filter((d) => !d.revokedAt && new Date(d.startsAt) <= now && new Date(d.endsAt) > now);
  return (
    <>
      <PageHead title={`District officer · ${user.districtId ?? ''}`} subtitle="Batches waiting for your review. Two different officers must approve each district decision." />
      <Tiles
        tiles={[
          { label: 'Waiting for my decision', value: queue.data?.length, href: '#/queue', attention: true },
          { label: 'Overdue', value: overdue(queue.data), hint: 'Past the SLA deadline', href: '#/queue', attention: true },
          { label: 'I can act as delegate', value: queue.data?.filter((q) => q.on_behalf_of).length, hint: 'Hand-overs to me', href: '#/queue' },
          { label: 'My active hand-overs', value: active.filter((d) => d.delegatorId === user.sub).length, hint: 'My queue is delegated', href: '#/delegations' },
          { label: 'District batches in review', value: count(batches.list, 'IN_REVIEW'), href: '#/batches' },
          { label: 'District batches approved', value: count(batches.list, 'APPROVED'), href: '#/batches' },
        ]}
      />
      <QueueList rows={queue.data} title="Waiting for my decision" />
      <RecentBatches list={batches.list} title="Batches in my district" />
    </>
  );
}

function QualityDashboard() {
  const batches = useBatchIndex();
  const queue = useLoad<QueueRow[]>(() => api('GET', '/api/workflow/queue'));
  return (
    <>
      <PageHead title="Quality team" subtitle="Large batches (50+ candidates) get an extra review after the district approves them." />
      <Tiles
        tiles={[
          { label: 'Large batches waiting', value: queue.data?.length, href: '#/queue', attention: true },
          { label: 'Overdue', value: overdue(queue.data), hint: 'Past the SLA deadline', href: '#/queue', attention: true },
          { label: 'Batches in review (all)', value: count(batches.list, 'IN_REVIEW'), href: '#/batches' },
        ]}
      />
      <QueueList rows={queue.data} title="Waiting for quality review" />
    </>
  );
}

function CentreDashboard() {
  const user = getSession()!.user;
  const batches = useBatchIndex();
  return (
    <>
      <PageHead
        title={user.name}
        subtitle="Upload candidates, see who qualifies and why, and follow each batch through approval to certificates."
        actions={<a className="button primary" href="#/batches">+ New batch</a>}
      />
      <Tiles
        tiles={[
          { label: 'Drafts', value: count(batches.list, 'DRAFT'), hint: 'Not yet submitted', href: '#/batches' },
          { label: 'Sent back to fix', value: count(batches.list, 'RETURNED'), hint: 'Fix and resubmit', href: '#/batches', attention: true },
          { label: 'In review', value: count(batches.list, 'IN_REVIEW'), hint: 'With officers', href: '#/batches' },
          { label: 'Approved', value: count(batches.list, 'APPROVED'), hint: 'Certificates issued', href: '#/batches' },
          { label: 'Rejected', value: count(batches.list, 'REJECTED'), href: '#/batches' },
        ]}
      />
      <RecentBatches list={batches.list} title="My batches" />
    </>
  );
}

export function Dashboard() {
  const role = getSession()!.user.role;
  if (role === 'STATE') return <StateDashboard />;
  if (role === 'DISTRICT_OFFICER') return <OfficerDashboard />;
  if (role === 'QUALITY') return <QualityDashboard />;
  return <CentreDashboard />;
}

export { PageHead };
