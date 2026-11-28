import { useState } from 'react';
import { CandidateLogin, StaffLogin } from './Login';
import { Verify } from './Verify';

/** Signed-out home: what SkillPass is, public verification, and sign-in for staff and candidates. */
export function Landing({ tab: initialTab = 'staff' }: { tab?: 'staff' | 'candidate' }) {
  const [tab, setTab] = useState(initialTab);
  return (
    <div className="landing">
      <div className="hero">
        <div className="hero-copy">
          <span className="pill">Navodaya Skills Mission</span>
          <h1>
            Skill certificates you can <span className="hl">trust instantly</span>.
          </h1>
          <p>Issued after a transparent, multi-level approval. Delivered to the candidate's phone. Verifiable by anyone in seconds, even if parts of the system are down.</p>
          <ul className="hero-points">
            <li><b>QR-verifiable</b> live status, never just a PDF</li>
            <li><b>Audited</b> every decision: who, when, under which rule</li>
            <li><b>Partner API</b> bulk checks with signed alerts</li>
          </ul>
        </div>
        <div className="hero-cards">
          <Verify />
          <section className="auth-card">
            <div className="tabs" role="tablist">
              <button role="tab" aria-selected={tab === 'staff'} className={tab === 'staff' ? 'active' : ''} onClick={() => setTab('staff')}>Staff sign in</button>
              <button role="tab" aria-selected={tab === 'candidate'} className={tab === 'candidate' ? 'active' : ''} onClick={() => setTab('candidate')}>Candidate sign in</button>
            </div>
            <div className="auth-body">{tab === 'staff' ? <StaffLogin /> : <CandidateLogin />}</div>
          </section>
        </div>
      </div>
      <footer className="landing-foot">SkillPass · certificate issuance and verification platform · demo environment</footer>
    </div>
  );
}
