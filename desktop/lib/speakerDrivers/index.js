'use strict';

/**
 * speakerDrivers/index.js — pick and harden the platform speaker driver.
 *
 * A speaker driver watches a meeting app's UI while a meeting is recorded and
 * answers, once per poll, "who is on the call, and who is speaking right now"
 * — the observations that let diarized "Speaker N" labels become real names.
 * Which driver serves which (app, platform) is the TARGETS table in
 * targets.js — the process/window rule per app — and the drivers themselves
 * are generic, because every supported app renders its call in embedded
 * Chromium and exposes the same accessibility tree:
 *
 *   Zoom / Teams / Slack Huddle + win32  → nativeWin.js (signed UIA helper: speakers-watch stream)
 *   Zoom / Teams / Slack Huddle + darwin → nativeMac.js (Accessibility API via koffi, on its own thread)
 *   Google Meet                 + win32  → nativeWin.js (the browser window carrying the meeting code)
 *   Google Meet                 + darwin → nativeMac.js (the browser page showing the call, in any browser)
 *   anything else                        → null         (the poller simply does not run)
 *
 * zoomWin.js / zoomMac.js remain as thin wrappers over the generic drivers.
 *
 * Contract every driver honours, enforced here for all of them:
 *
 *   driver = { source, poll(), dump(), close() }
 *   poll()  → Sample | null   Sample = { participants: [{ name, self? }],
 *                                        speaking: string[] | null, muted: string[],
 *                                        source, reason?, matched? }
 *             null = nothing readable this tick (window gone, helper missing,
 *             no permission). NEVER throws, NEVER hangs (raced against a
 *             timeout), never runs two probes at once.
 *   dump()  → object | null   a bounded snapshot for marker discovery.
 *   close() → releases helpers/handles.
 *
 * `speaking: null` carries `reason: 'indicator_unavailable'` — the same
 * distinction Wispr Flow's observation log makes. A driver reports `[]` when
 * its markers are configured and matched nobody; this wrapper downgrades that
 * to null until a marker has matched at least once in the session, because a
 * marker that has never fired (a stale class hash from an app update) is not
 * evidence of silence. After the first hit, `[]` means silence.
 */

const { loadMarkers } = require('../speakerMarkers');
const { TARGETS, SOURCES, targetFor } = require('./targets');

const POLL_TIMEOUT_MS = 1500;
const DUMP_TIMEOUT_MS = 10000;
const CLOSE_TIMEOUT_MS = 2000;

const TIMEOUT = Symbol('timeout');

/**
 * Which driver source serves (app, platform), or null — the TARGETS table.
 * @param {string} app  as detectMeetingApp() names it: 'Zoom' | 'Google Meet' | 'Microsoft Teams' | 'Slack Huddle'
 */
function selectDriver(app, platform = process.platform) {
  const t = targetFor(app, platform);
  return t ? t.source : null;
}

/** Resolve to the promise's value, or TIMEOUT after `ms`. The timer never keeps the process alive. */
function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * Wrap a raw driver so its methods can never throw, reject or hang. Exported
 * for tests; createSpeakerDriver applies it to every driver it returns.
 */
function wrap(raw, source, opts = {}) {
  // A driver whose probe is slower by nature (a browser page: a long walk)
  // declares its own budget; abandoning every poll would mean no samples.
  const pollMs = opts.pollTimeoutMs || (Number(raw.pollTimeoutMs) > 0 ? Number(raw.pollTimeoutMs) : POLL_TIMEOUT_MS);
  const dumpMs = opts.dumpTimeoutMs || DUMP_TIMEOUT_MS;
  const closeMs = opts.closeTimeoutMs || CLOSE_TIMEOUT_MS;
  const tag = `[speakers:${source}]`;

  // THE USER'S OWN ENTRY, BY THEIR NAME. Meet's own tile and its People-panel
  // row read the user's display name, not "You", so nothing in the window marks
  // them; read as a stranger, the user made a 1:1 call look like two other
  // people and the one-other-person naming never applied. `selfNames` is the
  // signed-in account's display name (ipc/meeting.js), and a participant or
  // tile with exactly that name is the user, in every app.
  const _key = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
  const selfKeys = new Set((Array.isArray(opts.selfNames) ? opts.selfNames : []).map(_key).filter(Boolean));
  const isSelfName = (name) => selfKeys.size > 0 && selfKeys.has(_key(name));
  const warned = new Set();
  const warnOnce = (key, msg) => {
    if (warned.has(key)) return;
    warned.add(key);
    console.warn(`${tag} ${msg}`);
  };

  let inflight = null;   // the poll still running, if any — polls never stack
  let proven = false;    // a speaking marker has matched at least once
  let closed = false;

  // Never throws: a thrown or rejected call is null (logged once per kind).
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
    // Per-participant class tokens, for the speaking-indicator discovery
    // (lib/speakerDiscovery.js). Passed through as the driver built them.
    if (Array.isArray(s.tiles)) {
      out.tiles = s.tiles.filter((t) => t && typeof t.name === 'string' && t.name && Array.isArray(t.classes))
        .map((t) => ({ name: t.name, self: t.self === true || isSelfName(t.name), classes: t.classes.filter((c) => typeof c === 'string' && c) }));
    }
    return out;
  }

  return {
    source,
    // The poller bounds each poll by this too (speakerPoller.js).
    pollTimeoutMs: pollMs,
    // The target (targets.js entry) rides through: the poller reads its
    // markersKey to persist a discovered speaking class under the right app.
    target: raw.target || null,

    async poll() {
      if (closed || inflight) return null;   // a slow probe is still running; do not stack another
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

    /** Switch the speaking marker mid-meeting (discovery found it). A class
     *  that was found by matching has, by definition, matched: `[]` is
     *  silence from here on. Never throws. */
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

    /** What the driver could see at its last reading ({ state, why, … }), or
     *  null when it does not say. For the meeting page's live line. Never throws. */
    status() {
      if (typeof raw.status !== 'function') return null;
      try {
        const s = raw.status();
        return s && typeof s === 'object' ? s : null;
      } catch { return null; }
    },
  };
}

/**
 * The driver for a meeting app on this platform, wrapped fail-open, or null
 * when the combination is unsupported or the driver cannot initialise.
 *
 * @param {{app: string, platform?: string, markers?: object, userDataDir?: string, timeouts?: object, selfNames?: string[]}} opts
 *   app        the string from lib/meetingCapture.js detectMeetingApp()
 *   markers    an already-loaded markers tree; otherwise loadMarkers({ userDataDir })
 *   selfNames  the signed-in user's display name(s): an entry with one is the user
 */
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
