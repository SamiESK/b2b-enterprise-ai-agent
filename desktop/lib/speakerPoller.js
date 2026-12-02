'use strict';


const fs = require('fs');
const path = require('path');
const { createObservationLog } = require('./speakerObservations');
const { eyesFrom, sameEyes } = require('./meetingEyes');

const POLL_TIMEOUT_MS = 1500;
const CLOSE_TIMEOUT_MS = 1500;
const DUMP_TIMEOUT_MS = 10000;
const UNREADABLE_TICKS = 30;
const DUMP_DELAY_MS = 10000;
const AUTO_DUMP_AFTER = 15;
const EYES_MISSES = 3;
const TAG = '[speakerPoller]';
const RUNBOOK = 'docs/runbooks/speaker-markers.md';
const TIMEOUT = Symbol('timeout');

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
  selfNames = null,
  onEyes = null,
} = {}) {
  const obs = log || createObservationLog();
  const started = Number.isFinite(startedAtMs) ? startedAtMs : Date.now();
  const interval = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 1000;

  let driver = null;
  let source = null;
  let running = false;
  let timer = null;
  let dumpTimer = null;
  let inflight = null;
  let summary = null;
  let sawSample = false, sawSpeaking = false, saidUnavailable = false, saidUnreadable = false, saidError = false;
  let nullRun = 0;
  let emptyRun = 0;
  let autoDumpTried = false;
  let autoDump = null;
  let eyes = null;
  let eyesMisses = 0;

  function noteEyes(sample) {
    if (typeof onEyes !== 'function' || !driver) return;
    let st = null;
    try { st = typeof driver.status === 'function' ? driver.status() : null; } catch { st = null; }
    const next = eyesFrom({ app, status: st, sample, selfNames: Array.isArray(selfNames) ? selfNames : [] });
    if (next.state === 'reading') eyesMisses = 0;
    else if (eyes && eyes.state === 'reading' && ++eyesMisses < EYES_MISSES) return;
    if (eyes && sameEyes(eyes, next)) return;
    eyes = next;
    try { onEyes(next); } catch { }
  }

  function resolveFactory() {
    if (typeof driverFactory === 'function') return driverFactory;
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
    const budget = Number(d.pollTimeoutMs) > 0 ? Number(d.pollTimeoutMs) + 250 : POLL_TIMEOUT_MS;
    const r = await callBounded(() => d.poll(), budget);
    if (r.error) {
      if (!saidError) { saidError = true; console.warn(`${TAG} poll failed: ${errText(r.error)} (further failures not logged)`); }
      return noSample();
    }
    if (r.timeout || !r.value || typeof r.value !== 'object') return noSample();
    const raw = r.value;
    const wallMs = Math.round((t0 + Date.now()) / 2);
    if (!source && typeof raw.source === 'string' && raw.source) source = raw.source;
    const sample = { ...raw, tMs: wallMs - started, wallMs, source: typeof raw.source === 'string' ? raw.source : (source || '') };
    if (!obs.add(sample)) return noSample();
    if (discovery && Array.isArray(raw.tiles) && raw.tiles.length) { try { discovery.add({ tMs: sample.tMs, wallMs, tiles: raw.tiles }); } catch { } }
    emptyRun = 0;
    noteEyes(raw);
    if (!sawSample) {
      sawSample = true;
      const names = obs.participants().map((p) => p.name + (p.self ? ' (you)' : ''));
      console.log(`${TAG} ${source || 'driver'}: ${names.length} participant(s): ${names.join(', ') || '—'}`);
    }
    if (!autoDumpTried && obs.size >= AUTO_DUMP_AFTER && obs.participants().length === 0) {
      autoDumpTried = true;
      dump().then((tree) => {
        if (!tree) return;
        autoDump = tree;
        console.log(`${TAG} ${source || 'driver'}: nobody found after ${AUTO_DUMP_AFTER} readings — kept a snapshot of the meeting window for the meeting's diagnostics (ui-dump.json)`);
      }).catch(() => { });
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
    if (inflight) { try { await inflight; } catch { } }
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
    eyes: () => eyes,
  };
}

module.exports = { createSpeakerPoller, POLL_TIMEOUT_MS, UNREADABLE_TICKS, DUMP_DELAY_MS, AUTO_DUMP_AFTER, EYES_MISSES };
