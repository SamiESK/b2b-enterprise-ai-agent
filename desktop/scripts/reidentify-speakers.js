#!/usr/bin/env node
'use strict';

/**
 * reidentify-speakers.js — run today's speaker pass again on a recorded meeting, and put the names
 * it finds into the saved transcript.
 *
 *   node scripts/reidentify-speakers.js                  # the newest meeting whose audio is still kept
 *   node scripts/reidentify-speakers.js <bundleDir>      # a given one (meeting-diagnostics/<startedAt>)
 *   node scripts/reidentify-speakers.js --dry-run        # say what would change, change nothing
 *     --replace-named   also rename lines that already have another name (never one you fixed by hand)
 *     --resummarize     rewrite the meeting's notes afterwards (uses your AI credits)
 *     --yes             do not ask before writing
 *
 * It replays the meeting's saved far-end audio through the app's own stop pipeline, the chunked path
 * the app runs now (docs/adr/0026), with the screen's observations: what `eval-speakers.js replay
 * --chunked` does. A line that is "Others" or "Speaker N" in the saved transcript and that the pass
 * now gives a name gets that name, through the same server route as the meeting view's speaker fix.
 * A line that already has a name keeps it unless --replace-named.
 *
 * Signs in with your QuickMind email and password, asked here and never shown or stored, or takes an
 * access token from QM_TOKEN. The audio is kept 7 days after a meeting. The meeting's diagnostics stay
 * on this machine; only the names go to the server.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');

const ev = require('./eval-speakers');
const diag = require('../lib/meetingDiagnostics');

const DESKTOP = path.join(__dirname, '..');
const API = (process.env.API_BASE_URL || 'https://api.tryquickmind.com').replace(/\/$/, '');
const BATCH = 200;   // the server's MAX_CHANGES per request (server/transcriptFix.js)

const RESERVED = /^(?:speaker\s+\d+|others|me)$/i;
const isName = (s) => typeof s === 'string' && !!s.trim() && !RESERVED.test(s.trim());
const isFar = (s) => s && typeof s === 'object' && s.speaker !== 'Me' && Number.isFinite(s.start) && Number.isFinite(s.end);
const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

function die(msg) { console.error(`reidentify-speakers: ${msg}`); process.exit(2); }

/** The newest bundle that can be re-run: its audio is still there, and its saved transcript. */
function latestBundle(root) {
  let names = [];
  try { names = fs.readdirSync(root); } catch { return null; }
  for (const n of names.sort().reverse()) {
    const dir = path.join(root, n);
    if (fs.existsSync(path.join(dir, diag.AUDIO_FILE)) && fs.existsSync(path.join(dir, diag.SEGMENTS_FILE))) return dir;
  }
  return null;
}

/** The saved meeting a bundle belongs to: meta.json's id, else the meeting that started within two
 *  minutes of it (the recorder and the server stamp the start independently, as findBundle allows). */
function meetingFor(meta, bundleStartMs, meetings) {
  if (meta && meta.meetingId) return meta.meetingId;
  if (!Number.isFinite(bundleStartMs)) return null;
  let best = null, bestD = 120000;
  for (const m of Array.isArray(meetings) ? meetings : []) {
    const d = Math.abs(Date.parse(m && m.started_at) - bundleStartMs);
    if (d < bestD) { bestD = d; best = m.id; }
  }
  return best;
}

/**
 * Which saved lines get which name: each far-end line of the saved transcript against the replay's
 * speaker covering most of it. Pure.
 * @returns {{ changes: Array<{index:number, speaker:string}>, groups: Array<{from:string,to:string,n:number}>,
 *             kept:number, unnamed:number, held:number }}
 *   kept     already the name the pass gives
 *   unnamed  the pass has no name for it either
 *   held     has another name, left alone (pass --replace-named to change it, never a hand fix)
 */
function planChanges(transcript, replayed, { replaceNamed = false } = {}) {
  const rep = (replayed || []).filter(isFar);
  const changes = [];
  const groups = new Map();
  let kept = 0, unnamed = 0, held = 0;
  (Array.isArray(transcript) ? transcript : []).forEach((s, index) => {
    if (!isFar(s)) return;
    const a = s.start, b = Math.max(s.end, s.start + 0.2);
    const by = new Map();
    for (const r of rep) { const ov = Math.min(b, r.end) - Math.max(a, r.start); if (ov > 0) by.set(r.speaker, (by.get(r.speaker) || 0) + ov); }
    let best = null, bs = 0;
    for (const [k, v] of by) if (v > bs) { bs = v; best = k; }
    if (!isName(best)) { unnamed++; return; }
    if (isName(s.speaker)) {
      if (same(best, s.speaker)) { kept++; return; }
      if (!replaceNamed || s.fixedBy === 'user') { held++; return; }
    }
    changes.push({ index, speaker: String(best).trim() });
    const k = `${s.speaker}\u0000${best}`;
    groups.set(k, (groups.get(k) || 0) + 1);
  });
  return {
    changes,
    groups: [...groups].map(([k, n]) => { const [from, to] = k.split('\u0000'); return { from, to, n }; }).sort((x, y) => y.n - x.n),
    kept, unnamed, held,
  };
}

/** The changes in requests the server takes (at most BATCH each). */
function batches(changes, size = BATCH) {
  const out = [];
  for (let i = 0; i < changes.length; i += size) out.push(changes.slice(i, i + size));
  return out;
}

// ── terminal and server ──────────────────────────────────────────────────────

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Hidden: write the question, not what is typed.
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(question); };
    rl.question(question, (answer) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer); });
  });
}

function client() {
  let token = process.env.QM_TOKEN || null, refresh = null;
  async function raw(method, p, body, auth = true) {
    const headers = { 'Content-Type': 'application/json' };
    if (auth && token) headers.Authorization = `Bearer ${token}`;
    const r = await fetch(`${API}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let j = null;
    try { j = await r.json(); } catch { /* not JSON */ }
    return { status: r.status, ok: r.ok, json: j || {} };
  }
  return {
    async signIn() {
      if (token) return;
      const email = process.env.QM_EMAIL || (await ask('QuickMind email: ')).trim();
      const password = await ask('Password (not shown): ', { hidden: true });
      const r = await raw('POST', '/api/auth/login', { email, password }, false);
      if (!r.ok || !r.json.access_token) die(`sign-in failed: ${r.json.error || `HTTP ${r.status}`}. An account that signs in with Google has no password here: pass QM_TOKEN instead.`);
      token = r.json.access_token; refresh = r.json.refresh_token || null;
    },
    async call(method, p, body) {
      let r = await raw(method, p, body);
      // The replay takes minutes: an access token can run out in between.
      if (r.status === 401 && refresh) {
        const t = await raw('POST', '/api/auth/refresh', { refresh_token: refresh }, false);
        if (t.ok && t.json.access_token) { token = t.json.access_token; refresh = t.json.refresh_token || refresh; r = await raw(method, p, body); }
      }
      if (!r.ok) throw new Error(`${method} ${p}: ${r.json.error || `HTTP ${r.status}`}`);
      return r.json;
    },
  };
}

// ── the run ──────────────────────────────────────────────────────────────────

async function main() {
  const argv = process.argv.slice(2);
  const flag = (f) => argv.includes(f);
  const opt = (f) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : null; };
  const takesValue = new Set(['--models', '--sidecar']);
  const target = argv.find((a, i) => !a.startsWith('--') && !takesValue.has(argv[i - 1]));
  const root = path.join(ev.userDataDir(), diag.DIR_NAME);
  const dir = target ? path.resolve(target) : latestBundle(root);
  if (!dir) die(`no meeting to re-run under ${root}: one needs its audio, which is kept 7 days`);
  for (const f of [diag.AUDIO_FILE, diag.SEGMENTS_FILE]) if (!fs.existsSync(path.join(dir, f))) die(`${path.join(dir, f)} is missing${f === diag.AUDIO_FILE ? ' (the audio is kept 7 days)' : ''}`);
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, diag.META_FILE), 'utf8')); } catch { /* an older bundle: matched by its start time */ }
  const models = ev.findModels(opt('--models'));
  if (!models) die(`models not found: run one meeting in the app first, or pass --models <dir> holding ${ev.SEG_MODEL} and ${ev.EMB_MODEL}`);
  const audioMin = fs.statSync(path.join(dir, diag.AUDIO_FILE)).size / 32000 / 60;
  console.log(`meeting ${path.basename(dir)} — ${audioMin.toFixed(0)} min of far-end audio`);

  // Signed in before the long part, so a wrong password does not cost a replay.
  const api = client();
  await api.signIn();
  const list = meta.meetingId ? null : await api.call('GET', '/api/meetings?brief=1&limit=20');
  const meetingId = meetingFor(meta, diag.startedAtOf(path.basename(dir)), list && list.meetings);
  if (!meetingId) die(`no saved meeting matches ${path.basename(dir)} (it may not have been saved)`);
  const meeting = await api.call('GET', `/api/meetings/${encodeURIComponent(meetingId)}`);
  const transcript = Array.isArray(meeting.transcript_json) ? meeting.transcript_json : [];
  console.log(`saved as "${meeting.title || 'Meeting'}": ${transcript.length} lines`);

  // A Mac that sleeps in the middle pauses the pass (docs/runbooks/speaker-eval.md): hold it awake.
  if (process.platform === 'darwin') { try { spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }).unref(); } catch { /* best effort */ } }

  process.env.QM_MODEL_DIR = models.dir;
  process.env.QM_DIARIZE_SCRIPT = ev.sidecarPath();
  if (!process.env.QM_NODE_BIN) process.env.QM_NODE_BIN = process.execPath;
  const { LocalMeetingStream } = require(path.join(DESKTOP, 'lib', 'localMeetingStream.js'));
  process.stdout.write(`running the speaker pass on the saved audio (about ${Math.max(1, Math.round(audioMin / 5))} min) `);
  const tick = setInterval(() => process.stdout.write('.'), 15000);
  let r;
  try { r = await ev.replayOnce(dir, LocalMeetingStream, { chunked: true }); } finally { clearInterval(tick); process.stdout.write('\n'); }
  if (!r.res) die(`the speaker pass failed: ${r.err ? r.err.message : 'no result'}`);
  const d = r.res.stats && r.res.stats.diarization;
  console.log(`speaker pass: ${d ? `${d.speakers} voice(s) from ${d.regions} regions` : 'no voices found'} in ${(r.ms / 1000).toFixed(0)}s`);

  const plan = planChanges(transcript, r.res.segments, { replaceNamed: flag('--replace-named') });
  console.log(`far-end lines: ${plan.changes.length} to name now, ${plan.kept} already right, ${plan.unnamed} the pass cannot name${plan.held ? `, ${plan.held} with another name left alone (--replace-named to change them)` : ''}`);
  for (const g of plan.groups) console.log(`  ${g.from} → ${g.to}: ${g.n} line(s)`);
  if (!plan.changes.length) { console.log('nothing to change'); return; }
  if (flag('--dry-run')) { console.log('dry run: nothing changed'); return; }
  if (!flag('--yes')) {
    const a = (await ask(`Write these ${plan.changes.length} name(s) into the meeting? [y/N] `)).trim().toLowerCase();
    if (a !== 'y' && a !== 'yes') { console.log('nothing changed'); return; }
  }
  let applied = 0;
  for (const changes of batches(plan.changes)) {
    const res = await api.call('PATCH', `/api/meetings/${encodeURIComponent(meetingId)}/segments`, { changes });
    applied += Number(res.applied) || 0;
  }
  console.log(`done: ${applied} line(s) named. Open the meeting in QuickMind to see them.`);
  if (flag('--resummarize')) {
    console.log('rewriting the notes with the new names…');
    await api.call('POST', `/api/meetings/${encodeURIComponent(meetingId)}/resummarize`);
    console.log('notes rewritten');
  } else console.log('the notes still use the old names: --resummarize rewrites them (uses AI credits)');
}

if (require.main === module) main().catch((e) => die(e.message));

module.exports = { planChanges, latestBundle, meetingFor, batches, isName };
