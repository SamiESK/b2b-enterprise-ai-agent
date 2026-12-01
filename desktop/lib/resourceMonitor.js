'use strict';

/**
 * resourceMonitor — what the machine looked like while a meeting recorded and
 * while it processed after End: memory headroom, QuickMind's own processes,
 * and the helpers it spawned (the transcriber, each diarizer pass), every few
 * seconds.
 *
 * Why: a 38-minute meeting left a Mac "super slow" and freezing while it
 * processed, and its diagnostic bundle could not say why. The bundle held what
 * the pipeline decided, not what it cost. These samples go into it
 * (resources.json), with a summary in meta.json: the lowest memory headroom,
 * swap, and the peak memory of the app and of each helper, before End and
 * after it.
 *
 * Memory headroom: os.freemem() alone misleads on macOS, which keeps "free"
 * memory near zero by filling it with cache. So macOS also reports
 * kern.memorystatus_level (the share of memory available — what Activity
 * Monitor's pressure graph is drawn from) and swap in use; Linux reports
 * MemAvailable and swap. Helpers are read with `ps` on macOS and Linux; on
 * Windows only the app and the system are sampled (the diarizer reports its
 * own peak, see diarize-audio.js usage()).
 *
 * Pure apart from the samplers it is handed: tests give it fakes. Never
 * throws; a sampler that fails costs its field in that one sample.
 */

const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');

// Sparse while recording (the meeting is long), dense while processing (that
// is when the machine froze).
const INTERVALS = Object.freeze({ recording: 15000, processing: 3000 });
const MAX_SAMPLES = 2000;
const CMD_TIMEOUT_MS = 2000;

const mb = (bytes) => Math.round(bytes / 1048576);

function run(cmd, args) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: CMD_TIMEOUT_MS, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
    } catch { resolve(''); }
  });
}

/** `sysctl -n kern.memorystatus_level vm.swapusage` → { memAvailablePct, swapUsedMB }. */
function parseDarwinSysctl(text) {
  const out = {};
  const lines = String(text || '').split('\n');
  if (/^\s*\d+\s*$/.test(lines[0] || '')) out.memAvailablePct = Number(lines[0].trim());
  const used = /used = ([\d.]+)([MG])/.exec(lines.slice(1).join(' '));
  if (used) out.swapUsedMB = Math.round(Number(used[1]) * (used[2] === 'G' ? 1024 : 1));
  return out;
}

/** /proc/meminfo → { availMB, swapUsedMB }. */
function parseMeminfo(text) {
  const kb = (key) => { const m = new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(String(text || '')); return m ? Number(m[1]) : null; };
  const out = {};
  const avail = kb('MemAvailable');
  if (avail != null) out.availMB = Math.round(avail / 1024);
  const st = kb('SwapTotal'), sf = kb('SwapFree');
  if (st != null && sf != null) out.swapUsedMB = Math.round((st - sf) / 1024);
  return out;
}

/** `ps -o pid=,rss=,%cpu= -p …` → [{ pid, rssMB, cpuPct }]. */
function parsePs(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s*$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), rssMB: Math.round(Number(m[2]) / 1024), cpuPct: Math.round(Number(m[3])) });
  }
  return out;
}

async function systemSample() {
  const out = { freeMB: mb(os.freemem()), totalMB: mb(os.totalmem()) };
  if (process.platform !== 'win32') {
    const l = os.loadavg();
    if (Array.isArray(l) && Number.isFinite(l[0])) out.load1 = Math.round(l[0] * 100) / 100;
  }
  if (process.platform === 'darwin') Object.assign(out, parseDarwinSysctl(await run('sysctl', ['-n', 'kern.memorystatus_level', 'vm.swapusage'])));
  else if (process.platform === 'linux') { try { Object.assign(out, parseMeminfo(fs.readFileSync('/proc/meminfo', 'utf8'))); } catch { /* no procfs */ } }
  return out;
}

async function childrenSample(pids) {
  if (process.platform === 'win32' || !pids.length) return [];
  return parsePs(await run('ps', ['-o', 'pid=,rss=,%cpu=', '-p', pids.join(',')]));
}

/**
 * @param {object} [opts]
 * @param {() => Promise<object>|object} [opts.system]   memory headroom sample
 * @param {(pids:number[]) => Promise<Array>} [opts.children]  per-pid { pid, rssMB, cpuPct }
 * @param {() => object|null} [opts.app]                   the app's own processes { mb, cpuPct, processes }
 * @param {() => Array<{role:string,pid:number}>} [opts.getChildren]  the helpers running now
 */
function createResourceMonitor({
  system = systemSample, children = childrenSample, app = null, getChildren = () => [],
  intervals = INTERVALS, maxSamples = MAX_SAMPLES, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  const samples = [];
  let phase = null, startedAt = 0, timer = null, running = false, busy = false;

  async function sampleNow() {
    if (busy || samples.length >= maxSamples) return null;
    busy = true;
    const s = { t: now() - startedAt, phase };
    try { Object.assign(s, (await system()) || {}); } catch { /* this field only */ }
    try { const a = app ? await app() : null; if (a) s.app = a; } catch { /* this field only */ }
    try {
      const kids = (getChildren() || []).filter((k) => k && Number.isFinite(k.pid));
      if (kids.length) {
        const byPid = new Map(((await children(kids.map((k) => k.pid))) || []).map((x) => [x.pid, x]));
        const seen = kids.map((k) => { const x = byPid.get(k.pid); return x ? { role: k.role, pid: k.pid, rssMB: x.rssMB, cpuPct: x.cpuPct } : null; }).filter(Boolean);
        if (seen.length) s.children = seen;
      }
    } catch { /* this field only */ }
    busy = false;
    samples.push(s);
    return s;
  }

  function arm() {
    if (!running || timer) return;
    timer = setTimer(tick, intervals[phase] || INTERVALS.recording);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  async function tick() {
    timer = null;
    await sampleNow();
    arm();
  }

  return {
    /** Sample now, then every `intervals[phase]`. */
    start(p = 'recording') {
      if (running) return;
      running = true; phase = p; startedAt = now();
      tick();
    },
    /** 'recording' → 'processing': a sample at the switch, then the denser pace. */
    setPhase(p) {
      if (!running || !p || p === phase) return;
      phase = p;
      if (timer) { clearTimer(timer); timer = null; }
      tick();
    },
    /** Stop sampling; { samples, summary }. Idempotent. */
    stop() {
      running = false;
      if (timer) { clearTimer(timer); timer = null; }
      return { samples: samples.slice(), summary: summarize(samples) };
    },
    sampleNow,
    get phase() { return phase; },
    get size() { return samples.length; },
  };
}

/** The numbers that say whether the machine was short of memory or CPU, per phase. */
function summarize(samples) {
  const part = (list) => {
    if (!list.length) return null;
    const pick = (f) => list.map(f).filter(Number.isFinite);
    const min = (f) => { const v = pick(f); return v.length ? Math.min(...v) : null; };
    const max = (f) => { const v = pick(f); return v.length ? Math.max(...v) : null; };
    const peakChildMB = {};
    for (const s of list) for (const c of s.children || []) if (Number.isFinite(c.rssMB) && (peakChildMB[c.role] == null || c.rssMB > peakChildMB[c.role])) peakChildMB[c.role] = c.rssMB;
    return {
      samples: list.length,
      minFreeMB: min((s) => s.freeMB),
      minAvailMB: min((s) => s.availMB),
      minMemAvailablePct: min((s) => s.memAvailablePct),
      maxSwapUsedMB: max((s) => s.swapUsedMB),
      maxLoad1: max((s) => s.load1),
      peakAppMB: max((s) => s.app && s.app.mb),
      peakAppCpuPct: max((s) => s.app && s.app.cpuPct),
      peakChildMB,
    };
  };
  const list = Array.isArray(samples) ? samples : [];
  return {
    totalMB: list.length ? list[0].totalMB ?? null : null,
    recording: part(list.filter((s) => s.phase === 'recording')),
    processing: part(list.filter((s) => s.phase === 'processing')),
  };
}

module.exports = { createResourceMonitor, summarize, parsePs, parseDarwinSysctl, parseMeminfo, systemSample, childrenSample, INTERVALS, MAX_SAMPLES };
