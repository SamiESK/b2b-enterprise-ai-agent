'use strict';

// speakerPoller.js — runs a speaker driver for the length of a recording and
// collects what the meeting app's window showed into an observation log
// (speakerObservations.js), which the recorders vote over live and at stop
// (speakerNaming.js). ADR 0012.
//
// It is the one impure piece of the feature: timers, the driver (accessibility
// APIs, helper processes — desktop/lib/speakerDrivers), the artifact on disk.
// Everything it touches can fail on a given machine — no helper, no permission,
// a Zoom update that renamed the UI class — and none of that may reach the
// recording. So: the drivers module is loaded lazily inside start() (a missing
// or broken module is "no observations"), every poll is wrapped AND raced
// against a timeout (a wedged driver is "no sample this tick"), the loop is a
// self-scheduling setTimeout (polls never overlap; the timer is unref'd so it
// never keeps the process alive), and the artifact write is best-effort.
//
// Receipts, not per-tick logs: the first sample (who was listed), the first
// tick the speaking indicator was readable, and ONE line if it never is — that
// one points at the runbook, because the fix is a marker on that machine.
//
// Clocks: each sample is stamped tMs = ms since the recorder started (the
// recording clock, what the NDJSON artifact records) AND wallMs = Date.now(),
// so a recorder that knows its own segment clock can re-stamp before the vote
// (speakerNaming.restampSamples).
//
// The artifact, `<userData>/speaker-observations/<startedAt>.ndjson`, is the
// same shape as the competitor's speakers.observations.ndjson so a bad
// attribution can be diagnosed from the two files: one meta line, one
// participant line per name (pids in first-seen order), one obs line per
// sample with names replaced by pids. It holds the roster of the user's own
// meeting and never leaves the machine.

const fs = require('fs');
const path = require('path');
const { createObservationLog } = require('./speakerObservations');
const { eyesFrom, sameEyes } = require('./meetingEyes');

const POLL_TIMEOUT_MS = 1500;     // a poll slower than this is abandoned for the tick
const CLOSE_TIMEOUT_MS = 1500;
const DUMP_TIMEOUT_MS = 10000;    // a tree dump walks the whole window
const UNREADABLE_TICKS = 30;      // this many ticks in a row without a readable indicator → one receipt
const DUMP_DELAY_MS = 10000;      // QM_SPEAKER_DUMP=1: driver.dump() this long after start
// THE WINDOW THAT NAMED NOBODY IS KEPT, ONCE. A Meet call on Windows was read
// 326 times and named nobody, and nothing on the machine said why: the
// observations hold what was FOUND, and the tree it was looked for in was
// gone. After this many readings with nobody in them, the poller takes one
// snapshot of the meeting window (driver.dump(), as QM_SPEAKER_DUMP=1 does)
// and hands it to the meeting's diagnostics (ui-dump.json, meetingDiagnostics),
// which stay on the machine. That snapshot is what the rules get fixed from.
const AUTO_DUMP_AFTER = 15;
// The live line (meetingEyes.js) leaves "watching" only after this many ticks
// in a row without a reading: one slow walk is not the call going away, and a
// line that flickers is worse than one a second late.
const EYES_MISSES = 3;
const TAG = '[speakerPoller]';
const RUNBOOK = 'docs/runbooks/speaker-markers.md';
const TIMEOUT = Symbol('timeout');

// Call fn — it may throw synchronously, return a value, or return a promise
// that rejects or never settles — and answer within ms whatever it does:
// { value } | { error } | { timeout: true }. A promise that settles after the
// race is already subscribed by Promise.race, so a late rejection is handled.
async function callBounded(fn, ms) {
  let p;
  try { p = Promise.resolve(fn()); } catch (e) { return { error: e }; }
  let timer = null;
  const clock = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms);
    if (timer.unref) timer.unref();
  });
  try {
    const v = await Promise.race([p, clock]);
    return v === TIMEOUT ? { timeout: true } : { value: v };
  } catch (e) {
    return { error: e };
  } finally {
    clearTimeout(timer);
  }
}

const errText = (e) => (e && e.message) ? e.message : String(e);

function createSpeakerPoller({
  app, startedAtMs, userDataDir, intervalMs = 1000, driverFactory, driverModule = './speakerDrivers',
  markers, log, platform = process.platform, discovery = null,
  selfNames = null,   // the signed-in user's display name(s): their own entry is marked self (speakerDrivers/index.js)
  onEyes = null,      // (eyes) — what the driver can see, each time the page's line would change (meetingEyes.js)
} = {}) {
  const obs = log || createObservationLog();
  const started = Number.isFinite(startedAtMs) ? startedAtMs : Date.now();
  const interval = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 1000;

  let driver = null;
  let source = null;
  let running = false;
  let timer = null;
  let dumpTimer = null;
  let inflight = null;      // the poll in progress, so stop() can keep its sample
  let summary = null;       // stop() is idempotent: the first answer is the answer
  // Receipts, each printed at most once.
  let sawSample = false, sawSpeaking = false, saidUnavailable = false, saidUnreadable = false, saidError = false;
  let nullRun = 0;          // consecutive samples whose `speaking` was unreadable
  let emptyRun = 0;         // consecutive ticks that produced no sample at all
  let autoDumpTried = false; // the one snapshot of a window that named nobody (AUTO_DUMP_AFTER)
  let autoDump = null;
  let eyes = null;          // the last eyes state sent (meetingEyes.js)
  let eyesMisses = 0;       // ticks in a row without a reading, while the line says "watching"

  // Tell the page what the driver can see, when its line would change. Never
  // throws: the line is a courtesy, the recording is not.
  function noteEyes(sample) {
    if (typeof onEyes !== 'function' || !driver) return;
    let st = null;
    try { st = typeof driver.status === 'function' ? driver.status() : null; } catch { st = null; }
    const next = eyesFrom({ app, status: st, sample, selfNames: Array.isArray(selfNames) ? selfNames : [] });
    if (next.state === 'reading') eyesMisses = 0;
    else if (eyes && eyes.state === 'reading' && ++eyesMisses < EYES_MISSES) return;
    if (eyes && sameEyes(eyes, next)) return;
    eyes = next;
    try { onEyes(next); } catch { /* the page is optional */ }
  }

  function resolveFactory() {
    if (typeof driverFactory === 'function') return driverFactory;
    // Lazy and guarded: the drivers module may be absent from a build, or throw
    // on load on a platform it does not know — either is "no observations".
    const mod = require(driverModule);
    return mod && typeof mod.createSpeakerDriver === 'function' ? mod.createSpeakerDriver : null;
  }

  function start() {
    if (running || summary) return false;
    let factory = null;
    try {
      factory = resolveFactory();
    } catch (e) {
      const why = e && e.code === 'MODULE_NOT_FOUND' ? 'not present' : errText(e);
      console.log(`${TAG} no speaker drivers (${why}) — labels stay anonymous`);
      return false;
    }
    if (!factory) { console.log(`${TAG} no speaker drivers (no createSpeakerDriver export) — labels stay anonymous`); return false; }
    let d = null;
    try { d = factory({ app, platform, markers, userDataDir, selfNames }); }
    catch (e) { console.log(`${TAG} driver failed to start for ${app || 'unknown app'}: ${errText(e)} — labels stay anonymous`); return false; }
    if (!d || typeof d.poll !== 'function') {
      console.log(`${TAG} no driver for ${app || 'unknown app'} on ${platform} — labels stay anonymous`);
      return false;
    }
    driver = d;
    source = typeof d.source === 'string' && d.source ? d.source : null;
    running = true;
    // The speaking-indicator discovery (lib/speakerDiscovery.js) is fed from
    // here and, when the recorder reaches a verdict, applied here: the driver
    // switches to the found class for the rest of the meeting, and the class is
    // saved as this machine's marker so the next meeting starts with it.
    if (discovery && typeof discovery.onFound === 'function') {
      discovery.onFound((res) => {
        const applied = typeof d.setSpeakingClasses === 'function' ? !!d.setSpeakingClasses([res.token]) : false;
        let saved = null;
        try {
          const key = (d.target && d.target.markersKey) || (source && source.startsWith('meet') ? 'meet' : null);
          const plat = platform === 'darwin' ? 'mac' : 'win';
          if (key && userDataDir) {
            const { saveMarkerOverride } = require('./speakerMarkers');
            saved = saveMarkerOverride({ userDataDir, key, platform: plat, patch: {
              speakingClasses: [res.token],
              discovered: { at: new Date().toISOString(), source, corr: res.corr, ticks: res.ticks },
            } });
          }
        } catch (e) { console.warn(`${TAG} could not save the discovered marker: ${errText(e)}`); }
        console.log(`${TAG} speaking indicator discovered: class "${res.token}" (corr ${res.corr}, ${res.ticks} ticks) — ${applied ? 'applied to the driver' : 'driver could not take it'}${saved ? `, saved to ${saved}` : ''}`);
      });
    }
    if (process.env.QM_SPEAKER_DUMP === '1') {
      dumpTimer = setTimeout(() => { dumpTimer = null; writeDump().catch(() => {}); }, DUMP_DELAY_MS);
      if (dumpTimer.unref) dumpTimer.unref();
    }
    tick();
    return true;
  }

  // Self-scheduling: the next poll is armed only when this one has settled, so
  // two can never run at once (a poll the timeout abandoned may still be
  // inside the driver, but the loop has moved on and it is never awaited).
  function tick() {
    if (!running) return;
    timer = null;
    inflight = poll().catch(() => {}).finally(() => {
      inflight = null;
      if (!running) return;
      timer = setTimeout(tick, interval);
      if (timer.unref) timer.unref();
    });
  }

  function noSample() {
    emptyRun++;
    if (emptyRun >= UNREADABLE_TICKS && !saidUnreadable) {
      saidUnreadable = true;
      // Say what the driver could see: "no samples" alone was all a tester's
      // log ever had to go on.
      let st = null;
      try { st = driver && typeof driver.status === 'function' ? driver.status() : null; } catch { st = null; }
      const why = st && st.why ? ` (${st.state}: ${st.why}${st.where ? ` in ${st.where}` : ''})` : '';
      console.log(`${TAG} no samples from ${source || 'the driver'} in ${UNREADABLE_TICKS} ticks${why} — the meeting window could not be read; see ${RUNBOOK}`);
    }
    noteEyes(null);
  }

  async function poll() {
    const d = driver;
    if (!d) return;
    const t0 = Date.now();
    // The driver's own budget when it declares one (meet_mac), else the default.
    const budget = Number(d.pollTimeoutMs) > 0 ? Number(d.pollTimeoutMs) + 250 : POLL_TIMEOUT_MS;
    const r = await callBounded(() => d.poll(), budget);
    if (r.error) {
      if (!saidError) { saidError = true; console.warn(`${TAG} poll failed: ${errText(r.error)} (further failures not logged)`); }
      return noSample();
    }
    if (r.timeout || !r.value || typeof r.value !== 'object') return noSample();
    const raw = r.value;
    // The read happened somewhere inside the call; the midpoint bounds the
    // error to half its duration, and is the instant itself for a fast driver.
    const wallMs = Math.round((t0 + Date.now()) / 2);
    if (!source && typeof raw.source === 'string' && raw.source) source = raw.source;
    const sample = { ...raw, tMs: wallMs - started, wallMs, source: typeof raw.source === 'string' ? raw.source : (source || '') };
    if (!obs.add(sample)) return noSample();
    if (discovery && Array.isArray(raw.tiles) && raw.tiles.length) { try { discovery.add({ tMs: sample.tMs, wallMs, tiles: raw.tiles }); } catch { /* discovery is a bonus */ } }
    emptyRun = 0;
    noteEyes(raw);
    if (!sawSample) {
      sawSample = true;
      const names = obs.participants().map((p) => p.name + (p.self ? ' (you)' : ''));
      console.log(`${TAG} ${source || 'driver'}: ${names.length} participant(s): ${names.join(', ') || '—'}`);
    }
    if (!autoDumpTried && obs.size >= AUTO_DUMP_AFTER && obs.participants().length === 0) {
      autoDumpTried = true;
      // In the background: a dump walks the whole window and can take seconds.
      dump().then((tree) => {
        if (!tree) return;
        autoDump = tree;
        console.log(`${TAG} ${source || 'driver'}: nobody found after ${AUTO_DUMP_AFTER} readings — kept a snapshot of the meeting window for the meeting's diagnostics (ui-dump.json)`);
      }).catch(() => { /* a bonus: no snapshot is no snapshot */ });
    }
    if (Array.isArray(raw.speaking)) {
      nullRun = 0;
      if (!sawSpeaking) {
        sawSpeaking = true;
        console.log(`${TAG} speaking indicator readable (${source || 'driver'})`);
      }
    } else {
      nullRun++;
      if (nullRun >= UNREADABLE_TICKS && !saidUnavailable) {
        saidUnavailable = true;
        console.log(`${TAG} indicator unavailable — see ${RUNBOOK}`);
      }
    }
  }

  function artifactDir() { return path.join(userDataDir, 'speaker-observations'); }

  // The NDJSON body: meta, participants (pids in first-seen order — the log's
  // registry order, then any name that only ever appeared in speaking/muted),
  // then one obs row per sample with names replaced by pids.
  function toNdjson(participants) {
    const pid = new Map();
    const rows = [];
    const pidOf = (name, self) => {
      if (!pid.has(name)) {
        pid.set(name, `p${pid.size + 1}`);
        rows.push({ participant: { pid: pid.get(name), name, self: !!self } });
      }
      return pid.get(name);
    };
    for (const p of participants) pidOf(p.name, p.self);
    const obsRows = obs.samples().map((s) => ({
      obs: {
        tMs: s.tMs,
        ...(Number.isFinite(s.wallMs) ? { wallMs: s.wallMs } : {}),
        speaking: s.speaking ? s.speaking.map((n) => pidOf(n, false)) : null,
        muted: (s.muted || []).map((n) => pidOf(n, false)),
      },
    }));
    const meta = { meta: { v: 1, app: app || null, source, os: platform, startedAtEpochMs: started, clock: 'recording_ms' } };
    return [meta, ...rows, ...obsRows].map((r) => JSON.stringify(r)).join('\n') + '\n';
  }

  function writeArtifact(participants) {
    try {
      const dir = artifactDir();
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${new Date(started).toISOString().replace(/:/g, '-')}.ndjson`);
      fs.writeFileSync(file, toNdjson(participants));
      return file;
    } catch (e) {
      console.warn(`${TAG} could not write the observation artifact: ${errText(e)}`);
      return null;
    }
  }

  async function dump() {
    const d = driver;
    if (!d || typeof d.dump !== 'function') return null;
    const r = await callBounded(() => d.dump(), DUMP_TIMEOUT_MS);
    return r.value && typeof r.value === 'object' ? r.value : null;
  }

  // QM_SPEAKER_DUMP=1: the discovery artifact for filling in UI markers — a
  // bounded snapshot of the meeting window's tree, written once, on purpose.
  async function writeDump() {
    if (!userDataDir) return;
    const tree = await dump();
    if (!tree) return;
    try {
      const dir = artifactDir();
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `dump-${Date.now()}.json`);
      fs.writeFileSync(file, JSON.stringify(tree, null, 2));
      console.log(`${TAG} UI dump written: ${file}`);
    } catch (e) {
      console.warn(`${TAG} could not write the UI dump: ${errText(e)}`);
    }
  }

  async function stop() {
    if (summary) return summary;
    const ran = running;
    running = false;
    if (timer) { clearTimeout(timer); timer = null; }
    if (dumpTimer) { clearTimeout(dumpTimer); dumpTimer = null; }
    // Keep the sample of a poll in progress; the wait is bounded by the poll's
    // own timeout.
    if (inflight) { try { await inflight; } catch { /* poll() never rejects */ } }
    const d = driver;
    driver = null;
    if (d && typeof d.close === 'function') await callBounded(() => d.close(), CLOSE_TIMEOUT_MS);
    const participants = obs.participants();
    const artifactPath = (ran && userDataDir) ? writeArtifact(participants) : null;
    summary = { samples: obs.size, participants, source, artifactPath, ...(discovery ? { discovery: { found: discovery.result || null, ticks: discovery.size } } : {}), ...(autoDump ? { uiDump: autoDump } : {}) };
    return summary;
  }

  return {
    start,
    stop,
    dump,
    log: obs,
    get running() { return running; },
    /** The last eyes state sent (meetingEyes.js), for a page opened mid-meeting. */
    eyes: () => eyes,
  };
}

module.exports = { createSpeakerPoller, POLL_TIMEOUT_MS, UNREADABLE_TICKS, DUMP_DELAY_MS, AUTO_DUMP_AFTER, EYES_MISSES };
