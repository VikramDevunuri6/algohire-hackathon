import { useState } from 'react';
import { api } from '../api';
import { setSession } from '../auth';
import { useAction, useLoad } from './ui';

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

interface DemoCandidate { name: string; phone: string; dateOfBirth: string }

export function CandidateLogin() {
  const [phone, setPhone] = useState('+91');
  const [dob, setDob] = useState('');
  const [challengeId, setChallengeId] = useState<string>();
  const [code, setCode] = useState('');
  const [demoCode, setDemoCode] = useState<string>();
  // Only answered by the server when DEMO_MODE is on; otherwise 404 and the picker stays hidden.
  const demo = useLoad<DemoCandidate[] | null>(() => api('GET', '/api/identity/auth/demo-candidates', undefined, { auth: false }).catch(() => null));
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
              setDemoCode(r.demoCode);
              if (r.demoCode) setCode(r.demoCode);
            });
          }}
        >
          {demo.data && demo.data.length > 0 && (
            <select
              defaultValue=""
              onChange={(e) => {
                const c = demo.data!.find((d) => `${d.phone}|${d.dateOfBirth}` === e.target.value);
                if (c) {
                  setPhone(c.phone);
                  setDob(c.dateOfBirth);
                }
              }}
            >
              <option value="">— Demo: pick a candidate —</option>
              {demo.data.map((d) => (
                <option key={`${d.phone}|${d.dateOfBirth}|${d.name}`} value={`${d.phone}|${d.dateOfBirth}`}>
                  {d.name} · {d.phone} · {d.dateOfBirth.split('-').reverse().join('/')}
                </option>
              ))}
            </select>
          )}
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
          {demoCode ? (
            <span className="demo-note">Demo mode: your code is <b className="mono">{demoCode}</b> (also sent by SMS). It is filled in; just click Verify.</span>
          ) : (
            <span>If your details match, a 6-digit code was sent by SMS.</span>
          )}
          <input placeholder="123456" value={code} onChange={(e) => setCode(e.target.value)} maxLength={6} />
          <button className="btn-primary" disabled={a.busy}>Verify</button>
          <button type="button" onClick={() => { setChallengeId(undefined); setDemoCode(undefined); setCode(''); }}>Start over</button>
        </form>
      )}
      {a.view}
    </section>
  );
}
