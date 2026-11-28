/**
 * Demo data, created through the public APIs exactly as users would (so every event, decision
 * and certificate is real). Idempotent: does nothing if the demo course already exists.
 *
 *   docker compose logs demo-seed     # prints the demo partner API key and phone numbers
 */
const BASE = process.env.GATEWAY_URL ?? 'http://localhost:8080';
const PASSWORD = process.env.DEMO_PASSWORD ?? 'skillpass-demo';
/** What a person opens in their browser (BASE may be an internal Docker hostname). */
const PUBLIC = process.env.PUBLIC_BASE_URL ?? 'http://localhost:8080';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(method: string, path: string, token?: string, body?: unknown, csv = false) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = csv ? 'text/csv' : 'application/json';
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : csv ? String(body) : JSON.stringify(body) });
  const text = await res.text();
  const json = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  return json;
}

async function until<T>(what: string, fn: () => Promise<T | undefined>, timeoutMs = 120_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* not ready yet */
    }
    await sleep(1_000);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const login = (username: string) => until(`login ${username}`, async () => (await call('POST', '/api/identity/auth/login', undefined, { username, password: PASSWORD })).token as string);

const RULES = {
  ELEC: { minAttendancePct: 75, components: [{ key: 'theory', label: 'Theory', maxMarks: 100, minMarks: 40, required: true }, { key: 'practical', label: 'Practical', maxMarks: 100, minMarks: 50, required: true }] },
  SOLAR: { minAttendancePct: 80, components: [{ key: 'theory', label: 'Theory', maxMarks: 100, minMarks: 45, required: true }, { key: 'practical', label: 'Practical', maxMarks: 100, minMarks: 60, required: true }], minTotalPct: 55 },
};

const NAMES = ['Asha Kumari', 'Ravi Shankar', 'Meena Iyer', 'Arjun Reddy', 'Kavya Nair', 'Suresh Patel', 'Divya Menon', 'Kiran Das', 'Lakshmi Rao', 'Manoj Singh', 'Pooja Sharma', 'Imran Khan'];

function csv(rows: { id: string; name: string; phone: string; dob: string; att: number; theory: number | 'AB'; practical: number | 'AB' }[]) {
  return ['id_type,id_number,name,phone,date_of_birth,attendance_pct,theory,practical', ...rows.map((r) => `ENROLMENT,${r.id},${r.name},${r.phone},${r.dob},${r.att},${r.theory},${r.practical}`)].join('\n');
}

async function queueStage(token: string, batchId: string) {
  return until(`stage for ${batchId}`, async () => ((await call('GET', '/api/workflow/queue', token)) as { batch_id: string; id: string }[]).find((s) => s.batch_id === batchId));
}

async function main() {
  const state = await login('state');
  const courses = (await call('GET', '/api/intake/courses', state)) as { code: string }[];
  if (courses.some((c) => c.code === 'ELEC-101')) {
    console.log('Demo data already present; nothing to do.');
    return;
  }
  const [centreA, centreB, officer1, officer2] = (await Promise.all(['centre-a', 'centre-b', 'officer1', 'officer2'].map(login))) as [string, string, string, string];
  const elec = await call('POST', '/api/intake/courses', state, { code: 'ELEC-101', title: 'Electrician (Domestic)', rules: RULES.ELEC, note: 'initial rules' });
  const solar = await call('POST', '/api/intake/courses', state, { code: 'SOLAR-201', title: 'Solar PV Installer', rules: RULES.SOLAR, note: 'initial rules' });
  // Rule versioning demo: the pass mark for theory was raised once.
  await call('POST', `/api/intake/courses/${elec.id}/rules`, state, { rules: { ...RULES.ELEC, components: [{ ...RULES.ELEC.components[0], minMarks: 45 }, RULES.ELEC.components[1]] }, note: 'Theory pass mark raised from 40 to 45' });

  // Batch 1: fully approved → certificates issued and delivered. The first candidate is the
  // demo candidate for OTP login.
  const b1 = await call('POST', '/api/intake/batches', centreA, { courseId: elec.id, title: 'Electrician — Nov 2026 morning batch' });
  const b1rows = NAMES.slice(0, 8).map((name, i) => ({ id: `DEMO1${String(i).padStart(4, '0')}`, name, phone: i === 0 ? '9900000001' : `98${String(10000000 + i * 7331).slice(0, 8)}`, dob: `200${i % 6}-0${(i % 9) + 1}-15`, att: i === 7 ? 70 : 88, theory: i === 6 ? 30 : 72, practical: 81 }));
  b1rows[0]!.dob = '2000-01-15';
  await call('POST', `/api/intake/batches/${b1.id}/candidates`, centreA, csv(b1rows), true);
  await call('POST', `/api/intake/batches/${b1.id}/submit`, centreA);
  const s1 = await queueStage(officer1, b1.id);
  await call('POST', `/api/workflow/stages/${s1.id}/decisions`, officer1, { decision: 'APPROVE' });
  await call('POST', `/api/workflow/stages/${s1.id}/decisions`, officer2, { decision: 'APPROVE' });
  const s1state = await queueStage(state, b1.id);
  const detail = await call('GET', `/api/workflow/stages/${s1state.id}`, state);
  const lowAttendance = (detail.candidates as { candidateId: string; name: string; qualified: boolean }[]).find((c) => c.name === NAMES[7]);
  await call('POST', `/api/workflow/stages/${s1state.id}/decisions`, state, {
    decision: 'APPROVE',
    overrides: lowAttendance ? [{ candidateId: lowAttendance.candidateId, reason: 'Hospitalised for 2 weeks; medical certificate verified by district office' }] : [],
  });

  // Batch 2: submitted, waiting for district review (for the live approval demo).
  const b2 = await call('POST', '/api/intake/batches', centreA, { courseId: solar.id, title: 'Solar PV — Nov 2026 batch' });
  await call('POST', `/api/intake/batches/${b2.id}/candidates`, centreA, csv(NAMES.slice(0, 6).map((name, i) => ({ id: `DEMO2${String(i).padStart(4, '0')}`, name: `${name.split(' ')[0]} ${['Verma', 'Joshi', 'Bose', 'Pillai', 'Ghosh', 'Mehta'][i]}`, phone: `97${String(20000000 + i * 1931).slice(0, 8)}`, dob: '2001-06-20', att: 90 - i * 3, theory: 60 + i, practical: i === 5 ? 'AB' : 70 }))), true);
  await call('POST', `/api/intake/batches/${b2.id}/submit`, centreA);

  // Batch 3: district 2 has a single officer, so the 2-officer quorum cannot be met by itself;
  // the SLA sweeper escalates it to the state office (moment 9).
  const b3 = await call('POST', '/api/intake/batches', centreB, { courseId: elec.id, title: 'Electrician — Lakeview evening batch' });
  await call('POST', `/api/intake/batches/${b3.id}/candidates`, centreB, csv(NAMES.slice(8, 12).map((name, i) => ({ id: `DEMO3${String(i).padStart(4, '0')}`, name, phone: `96${String(30000000 + i * 911).slice(0, 8)}`, dob: '1999-03-03', att: 85, theory: 66, practical: 77 }))), true);
  await call('POST', `/api/intake/batches/${b3.id}/submit`, centreB);

  // A partner portal with an API key and a webhook endpoint on the stand-in.
  const partner = await call('POST', '/api/partners/', state, { name: 'Demo Job Portal', webhookUrl: 'http://providers:4000/partner-portal/demo-portal/webhooks' });
  const key = await call('POST', `/api/partners/${partner.id}/keys`, state, {});

  const issued = await until('demo certificates', async () => {
    const r = await call('GET', `/api/certificate/batches/${b1.id}/issuance`, state);
    return r.summary.active >= 7 ? r : undefined;
  });
  console.log('\n=== SkillPass demo data ready ===');
  console.log(`Web app:            ${PUBLIC}   (staff password: ${PASSWORD})`);
  console.log(`Certificates:       ${issued.certificates.map((c: { number: string }) => c.number).join(', ')}`);
  console.log(`Verify one:         ${PUBLIC}/verify/${issued.certificates[0].number}`);
  console.log('Candidate login:    phone +919900000001, date of birth 2000-01-15; read the OTP at http://localhost:4000/_inbox?to=%2B919900000001');
  console.log(`Partner API key:    ${key.apiKey}`);
  console.log(`Partner webhook secret: ${partner.webhookSecret}`);
  console.log('Partner webhooks received: http://localhost:4000/partner-portal/demo-portal/webhooks');
}

main().catch((err) => {
  console.error(String(err));
  process.exit(1);
});
