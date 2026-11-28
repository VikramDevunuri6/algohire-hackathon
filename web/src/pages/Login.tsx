import { useState } from 'react';
import { api } from '../api';
import { setSession } from '../auth';
import { useAction } from './ui';

/** Seeded demo accounts (services/identity/src/seed.ts). Local demo convenience only. */
const DEMO_ACCOUNTS = [
  { username: 'state', label: 'State office — Priya Menon' },
  { username: 'quality', label: 'Quality team — Arun Pillai' },
  { username: 'officer1', label: 'District-1 officer — Kavitha Rao' },
  { username: 'officer2', label: 'District-1 officer — Sanjay Gupta' },
  { username: 'officer3', label: 'District-1 officer — Fatima Sheikh' },
  { username: 'officer4', label: 'District-2 officer — Rahul Verma' },
  { username: 'centre-a', label: 'Centre A — Sunrise Skills Centre (district-1)' },
  { username: 'centre-b', label: 'Centre B — Lakeview Training Institute (district-2)' },
];
const DEMO_PASSWORD = 'skillpass-demo';
const OTHER = '__other__';

export function StaffLogin() {
  const [choice, setChoice] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const a = useAction();
  return (
    <section>
      <h2>Staff login</h2>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void a.run(async () => {
            const r = await api('POST', '/api/identity/auth/login', { username, password }, { auth: false });
            setSession(r.token, r.user);
            location.hash = '#/';
          });
        }}
      >
        <select
          value={choice}
          onChange={(e) => {
            const v = e.target.value;
            setChoice(v);
            if (v === OTHER) {
              setUsername('');
              setPassword('');
            } else {
              setUsername(v);
              setPassword(v ? DEMO_PASSWORD : '');
            }
          }}
        >
          <option value="">— Select a user —</option>
          {DEMO_ACCOUNTS.map((d) => (
            <option key={d.username} value={d.username}>
              {d.label} ({d.username})
            </option>
          ))}
          <option value={OTHER}>Other user…</option>
        </select>
        {choice === OTHER && <input placeholder="username" value={username} onChange={(e) => setUsername(e.target.value)} />}
        <input placeholder="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <button className="btn-primary btn-lg" disabled={a.busy || !username}>Sign in</button>
      </form>
      {a.view}
      <small>Pick a demo user: the demo password ({DEMO_PASSWORD}) is filled in for you.</small>
    </section>
  );
}

export function CandidateLogin() {
  const [phone, setPhone] = useState('+91');
  const [dob, setDob] = useState('');
  const [challengeId, setChallengeId] = useState<string>();
  const [code, setCode] = useState('');
  const a = useAction();
  return (
    <section>
      <h2>Candidate login</h2>
      {!challengeId ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void a.run(async () => {
              const r = await api('POST', '/api/identity/auth/candidate/otp', { phone, dateOfBirth: dob }, { auth: false });
              setChallengeId(r.challengeId);
            });
          }}
        >
          <input placeholder="+91XXXXXXXXXX" value={phone} onChange={(e) => setPhone(e.target.value)} />
          <label>
            Date of birth <input type="date" value={dob} onChange={(e) => setDob(e.target.value)} />
          </label>
          <button className="btn-primary" disabled={a.busy}>Send code</button>
        </form>
      ) : (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void a.run(async () => {
              const r = await api('POST', '/api/identity/auth/candidate/verify', { challengeId, code }, { auth: false });
              setSession(r.token, r.user);
              history.replaceState(null, '', '/#/me');
              location.reload();
            });
          }}
        >
          <span>If your details match, a 6-digit code was sent by SMS.</span>
          <input placeholder="123456" value={code} onChange={(e) => setCode(e.target.value)} maxLength={6} />
          <button className="btn-primary" disabled={a.busy}>Verify</button>
          <button type="button" onClick={() => setChallengeId(undefined)}>Start over</button>
        </form>
      )}
      {a.view}
    </section>
  );
}
