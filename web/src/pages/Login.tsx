import { useState } from 'react';
import { api } from '../api';
import { setSession } from '../auth';
import { useAction } from './ui';

export function StaffLogin() {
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
        <input placeholder="username" value={username} onChange={(e) => setUsername(e.target.value)} />
        <input placeholder="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <button disabled={a.busy}>Log in</button>
      </form>
      {a.view}
      <small>Demo users: state, quality, officer1–4, centre-a, centre-b (password in SETUP.md).</small>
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
          <button disabled={a.busy}>Send code</button>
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
          <button disabled={a.busy}>Verify</button>
          <button type="button" onClick={() => setChallengeId(undefined)}>Start over</button>
        </form>
      )}
      {a.view}
    </section>
  );
}
