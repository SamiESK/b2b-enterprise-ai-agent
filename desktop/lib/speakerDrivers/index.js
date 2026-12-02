'use strict';


const { loadMarkers } = require('../speakerMarkers');
const { TARGETS, SOURCES, targetFor } = require('./targets');

const POLL_TIMEOUT_MS = 1500;
const DUMP_TIMEOUT_MS = 10000;
const CLOSE_TIMEOUT_MS = 2000;

const TIMEOUT = Symbol('timeout');

function selectDriver(app, platform = process.platform) {
  const t = targetFor(app, platform);
  return t ? t.source : null;
}

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

function wrap(raw, source, opts = {}) {
  const pollMs = opts.pollTimeoutMs || (Number(raw.pollTimeoutMs) > 0 ? Number(raw.pollTimeoutMs) : POLL_TIMEOUT_MS);
  const dumpMs = opts.dumpTimeoutMs || DUMP_TIMEOUT_MS;
  const closeMs = opts.closeTimeoutMs || CLOSE_TIMEOUT_MS;
  const tag = `[speakers:${source}]`;

  const _key = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
  const selfKeys = new Set((Array.isArray(opts.selfNames) ? opts.selfNames : []).map(_key).filter(Boolean));
  const isSelfName = (name) => selfKeys.size > 0 && selfKeys.has(_key(name));
  const warned = new Set();
  const warnOnce = (key, msg) => {
    if (warned.has(key)) return;
    warned.add(key);
    console.warn(`${tag} ${msg}`);
  };

  let inflight = null;
  let proven = false;
  let closed = false;

  async function guarded(name, fn, ms) {
    let p;
    try { p = Promise.resolve(fn()); } catch (e) {
      warnOnce(`${name}:throw`, `${name} threw: ${e && e.message}`);
      return null;
    }
    const safe = p.then((v) => v, (e) => {
      warnOnce(`${name}:reject`, `${name} failed: ${e && e.message}`);
      return null;
    });
    const r = await withTimeout(safe, ms);
    if (r === TIMEOUT) {
      warnOnce(`${name}:timeout`, `${name} exceeded ${ms} ms — treating it as nothing readable`);
      return null;
    }
    return r;
  }

  function shape(s) {
    if (!s || typeof s !== 'object') return null;
    const participants = (Array.isArray(s.participants) ? s.participants : [])
      .filter((p) => p && typeof p.name === 'string' && p.name)
      .map((p) => ((p.self || isSelfName(p.name)) ? { name: p.name, self: true } : { name: p.name }));
    const muted = (Array.isArray(s.muted) ? s.muted : []).filter((n) => typeof n === 'string' && n);
    const out = { participants, speaking: null, muted, source };
    if (Array.isArray(s.speaking)) {
      const list = s.speaking.filter((n) => typeof n === 'string' && n);
      if (list.length) { proven = true; out.speaking = list; }
      else if (proven) out.speaking = [];
      else out.reason = 'indicator_unavailable';
    } else {
      out.reason = typeof s.reason === 'string' && s.reason ? s.reason : 'indicator_unavailable';
    }
    if (s.matched && typeof s.matched === 'object') out.matched = s.matched;
    if (Array.isArray(s.tiles)) {
      out.tiles = s.tiles.filter((t) => t && typeof t.name === 'string' && t.name && Array.isArray(t.classes))
        .map((t) => ({ name: t.name, self: t.self === true || isSelfName(t.name), classes: t.classes.filter((c) => typeof c === 'string' && c) }));
    }
    return out;
  }

  return {
    source,
    pollTimeoutMs: pollMs,
    target: raw.target || null,

    async poll() {
      if (closed || inflight) return null;
      let p;
      try { p = Promise.resolve(raw.poll()); } catch (e) {
        warnOnce('poll:throw', `poll threw: ${e && e.message}`);
        return null;
      }
      inflight = p;
      const settle = () => { if (inflight === p) inflight = null; };
      p.then(settle, settle);
      const r = await guarded('poll', () => p, pollMs);
      return shape(r);
    },

    async dump() {
      if (closed) return null;
      const r = await guarded('dump', () => raw.dump(), dumpMs);
      return r && typeof r === 'object' ? r : null;
    },

    async close() {
      if (closed) return;
      closed = true;
      await guarded('close', () => raw.close(), closeMs);
    },

    setSpeakingClasses(list) {
      if (closed || typeof raw.setSpeakingClasses !== 'function') return false;
      try {
        const ok = !!raw.setSpeakingClasses(Array.isArray(list) ? list : []);
        if (ok) proven = true;
        return ok;
      } catch (e) {
        warnOnce('set:throw', `setSpeakingClasses threw: ${e && e.message}`);
        return false;
      }
    },

    status() {
      if (typeof raw.status !== 'function') return null;
      try {
        const s = raw.status();
        return s && typeof s === 'object' ? s : null;
      } catch { return null; }
    },
  };
}

function createSpeakerDriver({ app, platform = process.platform, markers, userDataDir, timeouts, selfNames } = {}) {
  const target = targetFor(app, platform);
  if (!target) return null;
  const source = target.source;
  let m = markers;
  if (!m || typeof m !== 'object') {
    try { m = loadMarkers({ userDataDir }); } catch { m = loadMarkers(); }
  }
  let raw = null;
  try {
    if (target.driver === 'nativeWin') raw = require('./nativeWin').createNativeWinDriver(target, m, { userDataDir });
    else if (target.driver === 'nativeMac') raw = require('./nativeMac').createNativeMacDriver(target, m, { userDataDir });
  } catch (e) {
    console.warn(`[speakers] ${source} driver failed to initialise: ${e && e.message}`);
    return null;
  }
  if (!raw) return null;
  return wrap(raw, source, { ...(timeouts || {}), selfNames });
}

module.exports = {
  createSpeakerDriver,
  selectDriver,
  SOURCES,
  TARGETS,
  POLL_TIMEOUT_MS,
  DUMP_TIMEOUT_MS,
  CLOSE_TIMEOUT_MS,
  _internal: { wrap, withTimeout, TIMEOUT },
};
