import { useEffect, useState } from 'react';
import { getSession, logout, onSessionChange, type User } from './auth';
import { useLive } from './live';
import { Batch, Batches } from './pages/Batches';
import { MyCertificates } from './pages/Candidate';
import { Dashboard } from './pages/Dashboard';
import { Landing } from './pages/Landing';
import { Delegations, Queue, Stage } from './pages/Queue';
import { Corrections, Courses, Partners, Stuck } from './pages/State';
import { reloaders } from './pages/ui';
import { Verify } from './pages/Verify';

function useHash() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash.replace(/^#/, '') || '/';
}

function LiveIndicator() {
  const mode = useLive(() => reloaders.forEach((r) => r()));
  return <span className={mode}>● {mode === 'live' ? 'live' : mode === 'polling' ? 'polling' : ''}</span>;
}

const NAV: Record<User['role'], [string, string][]> = {
  CENTRE: [['#/', 'Dashboard'], ['#/batches', 'Batches']],
  DISTRICT_OFFICER: [['#/', 'Dashboard'], ['#/queue', 'Queue'], ['#/batches', 'Batches'], ['#/delegations', 'Delegations']],
  QUALITY: [['#/', 'Dashboard'], ['#/queue', 'Queue'], ['#/batches', 'Batches']],
  STATE: [['#/', 'Dashboard'], ['#/queue', 'Final approvals'], ['#/batches', 'Batches'], ['#/courses', 'Courses & rules'], ['#/stuck', 'Stuck'], ['#/corrections', 'Corrections'], ['#/partners', 'Partners'], ['#/delegations', 'Delegations']],
  CANDIDATE: [['#/me', 'My certificates']],
};

function Staff({ user, route }: { user: User; route: string }) {
  const [, page, id] = route.split('/');
  switch (page) {
    case 'batch':
      return <Batch id={id!} />;
    case 'batches':
      return <Batches />;
    case 'queue':
      return <Queue />;
    case 'stage':
      return <Stage id={id!} />;
    case 'delegations':
      return <Delegations />;
    case 'courses':
      return <Courses />;
    case 'stuck':
      return <Stuck />;
    case 'corrections':
      return <Corrections />;
    case 'partners':
      return <Partners />;
    case 'me':
      return <MyCertificates />;
    default:
      return user.role === 'CANDIDATE' ? <MyCertificates /> : <Dashboard />;
  }
}

export function App() {
  const [session, setSession] = useState(getSession());
  useEffect(() => onSessionChange(() => setSession(getSession())), []);
  const route = useHash();
  const path = location.pathname;

  // Public pages work without a session: QR codes point at /verify/<number>.
  const verifyMatch = /^\/verify\/([^/]+)/.exec(path);
  let body;
  if (verifyMatch) body = <div className="narrow"><Verify initial={decodeURIComponent(verifyMatch[1]!)} /></div>;
  else if (!session) body = <Landing tab={path.startsWith('/candidate') ? 'candidate' : 'staff'} />;
  else body = <Staff user={session.user} route={route} />;

  return (
    <>
      <header>
        <a href="/" className="brand"><span className="brand-mark">SP</span><b>SkillPass</b></a>
        {session && !verifyMatch && NAV[session.user.role].map(([href, label]) => (
          <a key={href} href={href} className={`nav ${('#' + route) === href || (href === '#/' && route === '/') ? 'active' : ''}`}>{label}</a>
        ))}
        <span className="spacer" />
        {session && (
          <>
            {!verifyMatch && <LiveIndicator />}
            <span className="who">{session.user.name}<small>{session.user.role.replace('_', ' ').toLowerCase()}</small></span>
            <button onClick={() => { logout(); location.href = '/'; }}>Log out</button>
          </>
        )}
      </header>
      <main className={!session && !verifyMatch ? 'main-landing' : ''}>{body}</main>
    </>
  );
}
