// Records the 2-minute walkthrough against the running demo stack (docker compose up).
//   node video/record.mjs            -> video/skillpass-walkthrough.mp4 (+ timeline.json)
// Headless Chrome is driven over the DevTools protocol; frames come from Page.startScreencast
// with their real timestamps, so the MP4 plays at true speed. Everything shown is live:
// real approvals, real certificate, real `docker compose stop/start workflow`.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const G = 'http://localhost:8080';
const JAEGER = 'http://localhost:16686';
const SLIDES = `file://${join(HERE, 'slides')}`;
const DOCKER = process.env.DOCKER_BIN ?? '/Applications/Docker.app/Contents/Resources/bin/docker';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const FRAMES = join(HERE, 'frames');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ helpers: API + docker
async function api(method, path, body, token, headers = {}) {
  const res = await fetch(G + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}
async function until(fn, timeout = 60_000, every = 300) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    await sleep(every);
  }
  throw new Error('timed out');
}
const env = { ...process.env };
delete env.COMPOSE_PROJECT_NAME;
const docker = (...args) => execFileSync(DOCKER, args, { cwd: ROOT, env, stdio: 'pipe' }).toString();
const login = async (u) => (await api('POST', '/api/identity/auth/login', { username: u, password: 'skillpass-demo' })).body;

// ------------------------------------------------------------------ prepare fresh demo data
console.log('preparing data…');
const L = {};
for (const u of ['state', 'centre-a', 'officer1', 'officer2']) L[u] = await login(u);
const courses = (await api('GET', '/api/intake/courses', undefined, L.state.token)).body;
const course = courses.find((c) => c.code === 'ELEC-101') ?? courses[0];
const tag = randomBytes(2).toString('hex').toUpperCase();
const batch = (await api('POST', '/api/intake/batches', { courseId: course.id, title: `Electrician — video demo ${tag}` }, L['centre-a'].token)).body;
const csv = ['id_type,id_number,name,phone,date_of_birth,attendance_pct,theory,practical',
  `ENROLMENT,VID${tag}01,Neha Joshi,98${String(Date.now()).slice(-8)},2002-03-14,92,78,84`,
  `ENROLMENT,VID${tag}02,Rohan Mehta,97${String(Date.now() + 7).slice(-8)},2001-07-22,88,71,80`,
  `ENROLMENT,VID${tag}03,Aisha Khan,96${String(Date.now() + 13).slice(-8)},2003-01-09,95,85,90`].join('\n');
const up = await api('POST', `/api/intake/batches/${batch.id}/candidates`, csv, L['centre-a'].token, { 'content-type': 'text/csv' });
if (up.status !== 200) throw new Error(`upload failed: ${JSON.stringify(up.body)}`);
await api('POST', `/api/intake/batches/${batch.id}/submit`, undefined, L['centre-a'].token);
const stageFor = (u) => until(async () => ((await api('GET', '/api/workflow/queue', undefined, L[u].token)).body).find((s) => s.batch_id === batch.id)?.id);
const districtStage = await stageFor('officer1');
const partner = (await api('POST', '/api/partners/', { name: `Video demo portal ${tag}` }, L.state.token)).body;
const apiKey = (await api('POST', `/api/partners/${partner.id}/keys`, {}, L.state.token)).body.apiKey;
await until(async () => (await api('POST', '/api/partner/v1/verify', { certificates: [{ number: 'SP-2026-AAAA-AAAA-AAAA' }] }, undefined, { 'x-api-key': apiKey })).status === 200);
console.log('batch', batch.id, 'stage', districtStage);

// ------------------------------------------------------------------ browser (CDP)
rmSync(FRAMES, { recursive: true, force: true });
mkdirSync(FRAMES, { recursive: true });
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--remote-debugging-port=9334', `--user-data-dir=/tmp/skillpass-rec-${process.pid}`, '--window-size=1280,720', 'about:blank'], { stdio: 'ignore' });
const wsUrl = await until(async () => (await (await fetch('http://127.0.0.1:9334/json')).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl, 15_000, 200);
const sock = new WebSocket(wsUrl);
await new Promise((r) => (sock.onopen = r));
let msgId = 0;
const pending = new Map();
const listeners = [];
sock.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) { pending.get(d.id)(d.result); pending.delete(d.id); }
  if (d.method) listeners.forEach((l) => l(d));
};
const send = (method, params = {}) => new Promise((r) => { const i = ++msgId; pending.set(i, r); sock.send(JSON.stringify({ id: i, method, params })); });
const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))?.result?.value;

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1.5, mobile: false });

const frames = [];
listeners.push((d) => {
  if (d.method === 'Page.screencastFrame') {
    frames.push({ ts: d.params.metadata.timestamp, data: d.params.data });
    send('Page.screencastFrameAck', { sessionId: d.params.sessionId });
  }
});
const waitLoad = () => new Promise((r) => { const l = (d) => { if (d.method === 'Page.loadEventFired') { listeners.splice(listeners.indexOf(l), 1); r(); } }; listeners.push(l); setTimeout(r, 8000); });
async function nav(url, settle = 600) { const p = waitLoad(); await send('Page.navigate', { url }); await p; await sleep(settle); }
async function asUser(u, hash) {
  await nav(`${G}/`, 200);
  await evaluate(`sessionStorage.setItem('skillpass.session', ${JSON.stringify(JSON.stringify({ token: L[u].token, user: L[u].user }))}); location.hash = '${hash}'; location.reload(); true`);
  await waitLoad();
  await sleep(900);
}
/** Large on-screen caption so the video reads even without sound. */
async function caption(title, sub = '') {
  await evaluate(`(() => {
    let c = document.getElementById('rec-cap');
    if (!c) { c = document.createElement('div'); c.id = 'rec-cap'; document.body.appendChild(c);
      c.style.cssText = 'position:fixed;left:50%;bottom:22px;transform:translateX(-50%);z-index:99999;background:rgba(15,23,42,0.92);color:#fff;padding:12px 22px;border-radius:14px;font:600 20px -apple-system,system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,0.35);border-left:6px solid #f2c94c;max-width:1100px;text-align:center'; }
    c.innerHTML = ${JSON.stringify(title)} + (${JSON.stringify(sub)} ? '<div style="font-weight:400;font-size:15px;color:#cbd5e1;margin-top:3px">' + ${JSON.stringify(sub)} + '</div>' : '');
    return true; })()`);
}
/** Ring + click on a button/link by its text, so viewers see what was pressed. */
async function clickText(text) {
  const ok = await evaluate(`(async () => {
    const el = [...document.querySelectorAll('button, a')].find((e) => e.textContent.trim().includes(${JSON.stringify(text)}));
    if (!el) return false;
    el.scrollIntoView({ block: 'center' });
    el.style.outline = '4px solid #f2c94c'; el.style.outlineOffset = '4px'; el.style.transition = 'transform .15s'; el.style.transform = 'scale(1.06)';
    await new Promise((r) => setTimeout(r, 900));
    el.style.transform = 'scale(0.96)'; el.click();
    await new Promise((r) => setTimeout(r, 200)); el.style.transform = ''; return true; })()`);
  if (!ok) throw new Error(`button "${text}" not found`);
}

const timeline = [];
let t0 = 0;
const mark = (scene) => { const t = (Date.now() - t0) / 1000; timeline.push({ at: Number(t.toFixed(1)), scene }); console.log(`[${t.toFixed(1)}s] ${scene}`); };

// ------------------------------------------------------------------ RECORD
await nav(`${SLIDES}/architecture.html`, 300);
await send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
t0 = Date.now();

// 1. Architecture
mark('1 architecture');
await sleep(19_000);

// 2. District officer 1
mark('2 officer1 approves');
await asUser('officer1', `#/stage/${districtStage}`);
await caption('Step 1 · District officer 1 reviews the batch', 'workflow service · stage row locked, vote + count + outbox in one transaction');
await sleep(1500);
await clickText('Approve');
await sleep(2000);

// 3. District officer 2 → quorum
mark('3 officer2 approves (quorum)');
await asUser('officer2', `#/stage/${districtStage}`);
await caption('Step 2 · A second officer approves: quorum of 2 reached', 'the batch advances exactly once, even if both click at the same moment');
await sleep(1200);
await clickText('Approve');
await sleep(2000);

// 4. State office final approval
mark('4 state final approval');
const stateStage = await stageFor('state');
await asUser('state', `#/stage/${stateStage}`);
await caption('Step 3 · State office gives the final approval', 'emits batch.approved through the outbox to NATS JetStream');
await sleep(1200);
await clickText('Approve');
await sleep(1500);

// 5. Certificates appear (live)
mark('5 certificates issued');
await evaluate(`location.hash = '#/batch/${batch.id}'; true`);
await sleep(1200);
await caption('Step 4 · certificate service issues one PDF per candidate', 'fenced worker → registry + append-only journal → WhatsApp via notification');
const issued = await until(async () => { const r = await api('GET', `/api/certificate/batches/${batch.id}/issuance`, undefined, L.state.token); return r.body.summary?.active === 3 ? r.body : undefined; }, 60_000);
const number = issued.certificates[0].number;
await evaluate(`(() => { const h = [...document.querySelectorAll('h3')].find((e) => e.textContent.includes('Certificates')); if (h) h.scrollIntoView({ block: 'start' }); return true; })()`);
await sleep(4500);

// 6. One trace across services (Jaeger)
mark('6 trace across services');
const tp = docker('compose', 'exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'workflow', '-tAc', `select envelope->>'traceparent' from outbox where envelope->>'type'='batch.approved' and envelope->>'aggregateId'='${batch.id}'`).trim();
const traceId = tp.split('-')[1];
const traced = await until(async () => { const t = await (await fetch(`${JAEGER}/api/traces/${traceId}`)).json(); const svcs = new Set(Object.values(t.data?.[0]?.processes ?? {}).map((p) => p.serviceName)); return svcs.size >= 3; }, 30_000, 1000).catch(() => false);
if (traced) {
  await nav(`${JAEGER}/trace/${traceId}`, 1800);
  await caption('One trace follows the certificate across services', 'workflow → certificate → notification (OpenTelemetry context travels inside every event)');
  await sleep(7500);
} else console.log('trace not available; skipping the Jaeger scene');

// 7. Public verification
mark('7 public verification VALID');
await nav(`${G}/verify/${number}`, 1200);
await caption('Step 5 · Anyone verifies, no login (this is what the QR code opens)', 'verification service: read model rebuilt from the certificate journal');
await sleep(5500);

// 8. Failure: stop workflow
mark('8 failure: stop workflow');
await nav(`${SLIDES}/terminal.html`, 300);
await evaluate(`setCaption('Failure drill: stop the approvals service', 'a real docker command against the running stack'); true`);
await evaluate(`typeCmd('docker compose stop workflow')`);
const stopOut = docker('compose', 'stop', 'workflow').trim() || 'Container skillpass-workflow-1 Stopped';
await evaluate(`line('<span class="bad">' + ${JSON.stringify(stopOut.split('\n').pop().replace(/</g, ''))} + '</span>'); line('<span class="dim">approvals service is down</span>'); true`);
await sleep(2500);

mark('9 officer queue fails');
await asUser('officer1', '#/queue');
await caption('Approvals are down: the officer queue cannot load', 'nothing already approved is lost: events wait in each service\'s outbox');
await sleep(4000);

mark('10 verification still VALID');
await nav(`${G}/verify/${number}`, 1200);
await caption('…but public verification still answers VALID', 'verification has no dependency on the approvals service');
await sleep(4500);

mark('11 partner API still answers');
await nav(`${SLIDES}/terminal.html`, 300);
await evaluate(`setCaption('Partner API still answers too', 'bulk verification with an API key, rate-limited per lookup'); true`);
await evaluate(`typeCmd('curl -X POST /api/partner/v1/verify -H "x-api-key: spk_…" -d {certificates:[…]}')`);
const ptn = await api('POST', '/api/partner/v1/verify', { certificates: [{ number }, { number: 'SP-2026-0000-0000-0000' }] }, undefined, { 'x-api-key': apiKey });
const pretty = JSON.stringify(ptn.body.results.map((r) => ({ number: r.number, status: r.status })), null, 2);
await evaluate(`line('<span class="ok">HTTP ${ptn.status}</span>'); line(${JSON.stringify(pretty)}); true`);
await sleep(4500);

// 12. Recovery
mark('12 restore workflow');
await evaluate(`typeCmd('docker compose start workflow')`);
docker('compose', 'start', 'workflow');
await until(async () => (await api('GET', '/api/workflow/queue', undefined, L.officer1.token)).status === 200, 60_000, 500);
await evaluate(`line('<span class="ok">✓ workflow healthy: queue answering again, picks up where it left off</span>'); true`);
await sleep(2500);

// 13. Closing
mark('13 closing');
await nav(`${SLIDES}/end.html`, 300);
await sleep(6500);
mark('end');
const stopAt = Date.now() / 1000;
await send('Page.stopScreencast');
await sleep(300);
sock.close();
chrome.kill();

// ------------------------------------------------------------------ assemble MP4 at real speed
let list = '';
frames.forEach((f, i) => {
  const name = `f_${String(i).padStart(5, '0')}.jpg`;
  writeFileSync(join(FRAMES, name), Buffer.from(f.data, 'base64'));
  // Screencast timestamps are wall-clock seconds: each frame lasts until the next one (static
  // scenes produce no frames), and the last one lasts until recording stopped.
  const next = i + 1 < frames.length ? frames[i + 1].ts : Math.max(f.ts + 0.5, stopAt);
  list += `file '${name}'\nduration ${Math.max(0.001, next - f.ts).toFixed(3)}\n`;
});
list += `file 'f_${String(frames.length - 1).padStart(5, '0')}.jpg'\n`;
writeFileSync(join(FRAMES, 'list.txt'), list);
const out = join(HERE, 'skillpass-walkthrough.mp4');
// Trim to the measured end mark (the screencast clock and Date.now() can disagree on the last frame).
const endMark = timeline[timeline.length - 1].at;
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(FRAMES, 'list.txt'), '-t', String(endMark), '-vf', 'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p', '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-movflags', '+faststart', out]);
writeFileSync(join(HERE, 'timeline.json'), JSON.stringify({ certificate: number, batchId: batch.id, scenes: timeline }, null, 2));
rmSync(FRAMES, { recursive: true, force: true });
console.log('wrote', out);
