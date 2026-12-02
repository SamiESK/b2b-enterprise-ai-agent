'use strict';


const { execFile } = require('child_process');
const parse = require('./parse');
const { markersFor } = require('./targets');

const PID_RECHECK_MS = 3000;

const WHY_RANK = { 'tab-hidden': 4, 'no-call': 3, 'no-window': 2, unreadable: 1 };

function _electronTrusted() {
  try { return !!require('electron').systemPreferences.isTrustedAccessibilityClient(false); }
  catch { return false; }
}

function _pgrepExact(name, exec = execFile) {
  return new Promise((resolve) => {
    try {
      exec('pgrep', ['-x', name], { timeout: 1500 }, (err, out) => {
        if (err) return resolve([]);
        const pids = String(out || '').split(/\s+/).map((s) => parseInt(s, 10)).filter((n) => Number.isInteger(n) && n > 0);
        resolve(pids);
      });
    } catch { resolve([]); }
  });
}

function _pgrepNames(names, exec = execFile) {
  const list = (names || []).filter((n) => typeof n === 'string' && n);
  if (!list.length) return Promise.resolve([]);
  const pattern = list.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new Promise((resolve) => {
    try {
      exec('pgrep', ['-l', '-x', pattern], { timeout: 1500 }, (err, out) => {
        if (err) return resolve([]);
        const found = [];
        for (const line of String(out || '').split('\n')) {
          const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
          if (!m) continue;
          const pid = parseInt(m[1], 10);
          if (Number.isInteger(pid) && pid > 0 && list.includes(m[2])) found.push({ pid, name: m[2] });
        }
        found.sort((a, b) => list.indexOf(a.name) - list.indexOf(b.name));
        resolve(found);
      });
    } catch { resolve([]); }
  });
}

function _enableManualAccessibility(pid, exec = execFile) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(false);
  const script = `
function run() {
  ObjC.import('Cocoa');
  ObjC.import('ApplicationServices');
  try {
    const axApp = $.AXUIElementCreateApplication(${pid});
    const TRUE = ($.kCFBooleanTrue !== undefined) ? $.kCFBooleanTrue : $(true);
    $.AXUIElementSetAttributeValue(axApp, 'AXManualAccessibility', TRUE);
    return 'OK';
  } catch (e) { return 'QMERR:' + e; }
}`;
  return new Promise((resolve) => {
    try {
      exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 4000, maxBuffer: 1 << 20 }, (err, out) => {
        const ok = !err && String(out || '').trim() === 'OK';
        console.log(`[mac-ax-speakers] AXManualAccessibility for pid ${pid}: ${err ? 'exec-err ' + err.message : String(out || '').trim()}`);
        resolve(ok);
      });
    } catch { resolve(false); }
  });
}

function processNamesFor(target, cfg = {}) {
  if (Array.isArray(cfg.processNames)) {
    const list = cfg.processNames.filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim());
    if (list.length) return list;
  }
  if (typeof cfg.processName === 'string' && cfg.processName.trim()) return [cfg.processName.trim()];
  return Array.isArray(target && target.processNames) ? [...target.processNames] : [];
}

function _found(res) {
  if (!res || typeof res !== 'object') return false;
  if (typeof res.found === 'boolean') return res.found;
  return Array.isArray(res.nodes) || !!res.sample;
}

function createNativeMacDriver(target, markers, deps = {}) {
  if (!target || target.driver !== 'nativeMac') throw new Error('nativeMac: not a macOS AX target');
  const source = target.source;
  const cfg = { ...markersFor(target, markers) };
  const exec = deps.exec || execFile;
  const probe = deps.probe || ((pid, c, opts) => require('./axHost').appHost().probe(pid, c, opts, source));
  const trusted = deps.trusted || _electronTrusted;
  const now = deps.now || Date.now;
  const processNames = processNamesFor(target, cfg);
  const browser = !!target.browser;

  let live = [];
  let checkedAt = -Infinity;
  let current = null;
  const manualAxDone = new Set();
  let closed = false;
  let status = { state: 'looking', why: 'starting', app: target.app };

  const setStatus = (s) => { status = { app: target.app, ...s, at: now() }; };

  async function resolveLive(force = false) {
    const t = now();
    if (!force && t - checkedAt < PID_RECHECK_MS) return live;
    checkedAt = t;
    if (browser) {
      live = await _pgrepNames(processNames, exec);
    } else {
      let found = null;
      for (const name of processNames) {
        const pids = await _pgrepExact(name, exec);
        if (pids.length) { found = { pid: pids[0], name }; break; }
      }
      live = found ? [found] : [];
    }
    for (const pid of [...manualAxDone]) if (!live.some((p) => p.pid === pid)) manualAxDone.delete(pid);
    if (current && !live.some((p) => p.pid === current.pid)) current = null;
    return live;
  }

  async function manualAx(pid) {
    if (cfg.enableManualAccessibility === false || manualAxDone.has(pid)) return false;
    manualAxDone.add(pid);
    await _enableManualAccessibility(pid, exec);
    return true;
  }

  async function read(opts) {
    if (closed) return null;
    if (!trusted()) { setStatus({ state: 'blocked', why: 'accessibility' }); return null; }
    const procs = await resolveLive();
    if (!procs.length) { setStatus({ state: 'looking', why: 'not-running' }); return null; }
    const order = current ? [current, ...procs.filter((p) => p.pid !== current.pid)] : procs;
    let miss = null;
    for (const p of order) {
      if (!browser) await manualAx(p.pid);
      let res = await probe(p.pid, cfg, opts);
      if (browser && res && ((_found(res) && res.kind === 'window') || res.why === 'tab-hidden') && await manualAx(p.pid)) {
        res = await probe(p.pid, cfg, opts);
      }
      if (_found(res)) {
        current = p;
        const nodes = Number.isInteger(res.nodeCount) ? res.nodeCount : (Array.isArray(res.nodes) ? res.nodes.length : 0);
        setStatus({ state: 'reading', where: p.name, kind: res.kind || 'window', title: res.title || '', nodes, partial: !!res.partial, ms: Number(res.ms) || 0 });
        return { pid: p.pid, name: p.name, ...res };
      }
      if (!res) checkedAt = -Infinity;
      const why = res ? (res.why || 'no-window') : 'unreadable';
      if (!miss || (WHY_RANK[why] || 0) > (WHY_RANK[miss.why] || 0)) miss = { why, where: p.name, ...(res && res.tab ? { tab: res.tab } : {}) };
    }
    setStatus({ state: 'looking', ...miss });
    return null;
  }

  return {
    source,
    target,
    ...(browser ? { pollTimeoutMs: (Number(cfg.budgetMs) || 700) + 2500 } : {}),

    async poll() {
      const res = await read({ full: false, sample: true });
      if (!res) return null;
      return res.sample || parse.sampleFromAxNodes(res.nodes, cfg);
    },

    async dump() {
      const res = await read({ full: true, sample: true });
      if (!res) return null;
      return {
        source,
        app: target.app,
        pid: res.pid,
        process: res.name,
        processNames,
        partial: !!res.partial,
        kind: res.kind || 'window',
        title: res.title || '',
        markers: cfg,
        nodes: res.nodes,
        sample: res.sample || parse.sampleFromAxNodes(res.nodes, cfg),
      };
    },

    async close() { closed = true; },

    setSpeakingClasses(list) {
      cfg.speakingClasses = parse.classTokens(Array.isArray(list) ? list : []);
      return true;
    },

    status() { return { ...status }; },

    _state() { return { pid: current ? current.pid : (live[0] ? live[0].pid : null), live: live.map((p) => ({ ...p })), manualAxDone: [...manualAxDone], speakingClasses: cfg.speakingClasses }; },
  };
}

function isAvailable() {
  return process.platform === 'darwin' && _electronTrusted();
}

function noteLaunchOutcome(outcome) {
  try {
    const core = require('./axCore');
    core.configure(require('./axHost').electronCoreConfig());
    core.noteLaunchOutcome(outcome);
  } catch {}
}

module.exports = {
  createNativeMacDriver,
  processNamesFor,
  isAvailable,
  noteLaunchOutcome,
  _internal: { _pgrepExact, _pgrepNames, _enableManualAccessibility, _found, WHY_RANK },
};
