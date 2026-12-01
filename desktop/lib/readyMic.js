/**
 * readyMic — the pill's microphone: opened on the press, every word from the key.
 *
 * ── WHAT WAS LOST, MEASURED ─────────────────────────────────────────────────
 * "it won't catch the first 1-3 words i said". A loop on the real pill page (a
 * fake microphone whose tone says WHEN each moment was spoken; the bytes that
 * went towards Deepgram decoded and read back, scripts/voice-edge-probe.js):
 *   · whatever the mic took to open after the key was lost, and the start
 *     sound had already said "go". 158–166 ms on a mic that opens in 150 ms;
 *     about a second on a Bluetooth headset switching to its call profile.
 *     On the user's Mac the open took far longer than the device does: the
 *     pill's getUserMedia waits on Electron's main thread, and main spent the
 *     moment after every press in a synchronous Accessibility read. That is
 *     lib/micFirst.js's to fix, and it is the real fix.
 *   · the noise gate (an RMS check every 20 ms, threshold 0.008) muted a soft
 *     first word: 238–262 ms of a quiet onset.
 * Chromium's own processing (echo cancellation, noise suppression, auto gain)
 * lost nothing at the start through its real capture path.
 *
 * ── WHAT THIS DOES ──────────────────────────────────────────────────────────
 * 1. OPEN ON THE PRESS, AT ONCE. getUserMedia goes out with nothing ahead of
 *    it (no device listing first: that waits on main too), by id: the mic
 *    picked in Settings (qm_mic_device), else the built-in mic (recommended,
 *    targetMic), else the system default. The hotkey used to ignore the pick.
 *    It closes 3 s after the take, so the system shows the mic in use only
 *    around a recording, as Wispr Flow does.
 * 2. FROM THE KEY. The recorder hears the mic through a delay line. At the
 *    press the line is set to how late the press reached the recorder, never
 *    further back than the mic has been open, so a take begins at the key-down
 *    whenever the mic was already open: a take within 3 s of the last.
 * 3. READY BETWEEN TAKES: NOT OFFERED. A policy that keeps the mic open
 *    (readyPolicy, `enabled`) is still here, and measured the cut within 6 ms
 *    of the key, but its Settings switch was removed on 2026-10-30 ("not
 *    needed") and main reports it off (ipc/settings.js mic:ready-inputs).
 * 4. NO GATE. Nothing between the mic and the recorder decides what is speech.
 * The graph renders to no output device (sinkId 'none'): it must never wake
 * headphones, and a Bluetooth output changing profile must not stall it.
 *
 * ── NEVER KEPT OPEN ─────────────────────────────────────────────────────────
 * Before setup is finished, without microphone permission, or for a Bluetooth
 * headset, whatever the setting says. Holding a headset's mic open keeps it in
 * the call profile, so everything it plays is call quality. The mic is never
 * opened just to find out what it is: the device list's label says whether it
 * is Bluetooth. The pill plays the start sound once the mic is live, so it
 * never tells anyone to speak into nothing.
 *
 * Loaded as a classic script in mini-strip.html (window.QMReadyMic) and
 * required by the tests. Everything is inside one function, because classic
 * scripts share one global scope (see lib/uiSound.js): this file declares no
 * top-level name at all.
 */
(function (host) {
  'use strict';

  const PRE_ROLL_MAX_MS = 600;      // how far back a take can reach for its key
  const PRE_ROLL_SAFETY_MS = 30;    // capture latency + clock jitter: a hair before the key, never after it
  const SETTLE_MS = 40;             // the line's move reaching the recorder's track (measured 10–20 ms)
  const IDLE_RELEASE_MS = 3000;     // a mic that is not kept ready closes this long after a take
  const DEVICE_SETTLE_MS = 400;     // a device change arrives as several events
  const RECHECK_MS = 60000;         // permission granted later, a track that died in sleep

  // macOS: Chromium names an input by its transport, "AirPods Pro (Bluetooth)".
  // Windows: a headset's mic IS its call profile, "Headset (WH-1000XM4
  // Hands-Free AG Audio)", "Microphone (AirPods Pro Hands-Free)", "… LE Audio";
  // but Windows 11 often says only "Headset (WH-1000XM4)". So the wireless-only
  // product lines count too. A wrong guess here only costs the old behaviour
  // (opened on the press); a miss holds someone's headphones in call quality.
  const BLUETOOTH_RE = /\(Bluetooth( LE)?\)|\bBluetooth\b|Hands-?Free|\bAG Audio\b|\bLE Audio\b/i;
  const WIRELESS_RE = /\b(AirPods|Powerbeats|Beats (Fit|Studio|Solo|Flex)|Galaxy Buds|Pixel Buds|Surface (Earbuds|Headphones)|W[HF]-1000XM\d|LinkBuds|QuietComfort|QC ?(35|45|Ultra)|Jabra Elite|Soundcore|Nothing Ear)/i;

  function isBluetoothMic(label) {
    const l = String(label || '');
    return BLUETOOTH_RE.test(l) || WIRELESS_RE.test(l);
  }

  /** "Default - MacBook Pro Microphone (Built-in)" → "MacBook Pro Microphone (Built-in)". */
  function _bareLabel(label) {
    return String(label || '').replace(/^(Default|Communications)\s*-\s*/i, '').trim();
  }

  /**
   * Keep the mic open between takes?
   * @param {{enabled?: boolean, access?: string, onboarded?: boolean, label?: string}} o
   * @returns {{keep: boolean, why: string}}
   */
  function readyPolicy({ enabled, access, onboarded, label } = {}) {
    // OPT-IN. The default is Wispr Flow's: the mic is open only while you
    // record. Kept open, the system shows it in use the whole time QuickMind
    // runs ("Wispr doesn't have this… it is not always on, only when I
    // enable it"). The press itself opens it in milliseconds once nothing
    // else holds Electron's main thread (lib/micFirst.js).
    if (enabled !== true) return { keep: false, why: 'off in Settings' };
    if (onboarded === false) return { keep: false, why: 'setup is not finished' };
    if (access !== 'granted') return { keep: false, why: `microphone access is ${access || 'unknown'}` };
    if (!label) return { keep: false, why: 'the microphone is not known yet' };
    if (isBluetoothMic(label)) return { keep: false, why: 'a Bluetooth headset (an open mic holds it in call quality)' };
    return { keep: true, why: 'ready' };
  }

  /**
   * How far back a take starts, in ms: to its key, never before the mic
   * opened (that part of the line is silence), never past the line's reach.
   */
  function preRollMs({ keyAt, now, openedAt }) {
    const key = Number.isFinite(keyAt) && keyAt > 0 ? keyAt : now;
    const toKey = now - key + PRE_ROLL_SAFETY_MS;
    const sinceOpen = Number.isFinite(openedAt) && openedAt > 0 ? now - openedAt : 0;
    return Math.max(0, Math.round(Math.min(toKey, sinceOpen, PRE_ROLL_MAX_MS)));
  }

  // The computer's own mic: macOS names its transport "(Built-in)", and a
  // Windows laptop's is a "Microphone Array". Nothing looser: a virtual device
  // (a meeting app's, a loopback) taken for a mic records silence.
  const BUILT_IN_RE = /\(Built-in\)|\bMicrophone Array\b/i;

  // Settings → Microphone: '' (never picked) is "Built-in mic (recommended)",
  // AUTO_MIC is "Auto-detect" (the computer's own setting), anything else a
  // device id. src/shared/mic-watch.js keeps the same value.
  const AUTO_MIC = 'auto';

  /** The computer's own mic in a device list: never an alias, a headset or a virtual device. */
  function ownMic(devices) {
    return (Array.isArray(devices) ? devices : []).find((d) => d && d.kind === 'audioinput'
      && d.deviceId !== 'default' && d.deviceId !== 'communications'
      && BUILT_IN_RE.test(d.label || '') && !isBluetoothMic(d.label)) || null;
  }

  /**
   * The input a take will use, from Settings → Microphone (as Wispr Flow
   * does it):
   *  · a device picked there, while it is plugged in;
   *  · "Built-in mic (recommended)": the default, and where an unplugged pick
   *    falls: the computer's own mic, whatever the system default is. A
   *    Bluetooth headset's mic switches it to its call profile: the music in
   *    it drops to phone quality, the mic answers late and silent, and it
   *    takes about 3 s to come back after. On the user's Mac, "AirPods
   *    (Bluetooth)" opened 294–1,573 ms after the key and came back to 48 kHz
   *    2.9 s after each take; the built-in mic opened in 292–368 ms and the
   *    music was never touched;
   *  · "Auto-detect" (AUTO_MIC): the computer's own setting, a headset too.
   * With no mic of its own (a desktop Mac, a closed lid): the system default.
   * `builtIn` marks the recommended mic; `instead` names a different system
   * default passed over for it.
   */
  function targetMic(devices, savedId) {
    const inputs = (Array.isArray(devices) ? devices : []).filter((d) => d && d.kind === 'audioinput');
    const def = inputs.find((d) => d.deviceId === 'default') || inputs[0];
    if (savedId && savedId !== AUTO_MIC) {
      const saved = inputs.find((d) => d.deviceId === savedId);
      if (saved) return { id: saved.deviceId, label: saved.label || '', groupId: saved.groupId || '' };
    }
    const own = savedId === AUTO_MIC ? null : ownMic(inputs);
    if (own) {
      const t = { id: own.deviceId, label: own.label || '', groupId: own.groupId || '', builtIn: true };
      if (def && !sameDevice(def, t)) t.instead = _bareLabel(def.label);
      return t;
    }
    return { id: null, label: (def && def.label) || '', groupId: (def && def.groupId) || '' };
  }

  /** Is the open mic the one a take would use now? Group ids where both have one. */
  function sameDevice(open, target) {
    if (!open || !target) return false;
    if (open.groupId && target.groupId) return open.groupId === target.groupId;
    return !!target.label && _bareLabel(open.label) === _bareLabel(target.label);
  }

  /**
   * The pill's microphone. Browser APIs come in through `env` so the tests can
   * drive it without a browser.
   *
   * @param {object} env
   * @param {(c: object) => Promise<MediaStream>} env.getUserMedia
   * @param {() => Promise<object[]>} env.enumerateDevices
   * @param {() => AudioContext|null} env.makeContext      a context with no output device
   * @param {object} env.constraints                       the audio constraints of every open
   * @param {() => string} env.savedId                     Settings' pick ('' = system default)
   * @param {() => Promise<{enabled, access, onboarded}>} env.policyInputs
   */
  function createReadyMic(env) {
    const now = env.now || (() => Date.now());
    const setTimer = env.setTimer || setTimeout;
    const clearTimer = env.clearTimer || clearTimeout;
    const sleep = env.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const log = env.log || (() => {});

    let stream = null, track = null, openedAt = 0, device = null;   // device: { label, groupId }
    let ctx = null, delay = null, recordStream = null;
    let opening = null;          // an open in flight
    let busy = false;            // a take holds it
    let takes = 0, take = 0;     // the take that holds it (a stale take's end must not free the next one)
    let idleTimer = null;
    let refreshing = null, refreshAgain = false;
    let lastPolicy = { keep: false, why: 'not checked yet' };
    let lookOwn = null;          // the computer's own mic as the last look listed it: a press lists nothing
    let lookInstead = '';        // the system default the built-in mic is used in place of, for the log

    const live = () => !!(track && track.readyState === 'live' && recordStream);

    function _cancelIdle() {
      if (idleTimer) { clearTimer(idleTimer); idleTimer = null; }
    }

    function _close(why) {
      _cancelIdle();
      const had = !!stream;
      if (stream) { try { stream.getTracks().forEach((t) => t.stop()); } catch { /* already stopped */ } }
      if (ctx) { try { ctx.close(); } catch { /* already closed */ } }
      stream = null; track = null; device = null; openedAt = 0;
      ctx = null; delay = null; recordStream = null;
      if (had) log(`[mic] released ${why}`);
    }

    /** The take's path: mic → delay line → a stream to record. The raw stream if there is no Web Audio. */
    function _graph(s) {
      try {
        const c = env.makeContext && env.makeContext();
        if (!c) throw new Error('no AudioContext');
        const src = c.createMediaStreamSource(s);
        const d = c.createDelay(PRE_ROLL_MAX_MS / 1000 + 0.1);
        d.delayTime.value = 0;
        const out = c.createMediaStreamDestination();
        src.connect(d);
        d.connect(out);
        if (c.state === 'suspended' && c.resume) c.resume().catch(() => {});
        ctx = c; delay = d; recordStream = out.stream;
      } catch (e) {
        log(`[mic] no delay line (${(e && e.message) || e}): recording the mic as it is`);
        ctx = null; delay = null; recordStream = s;
      }
    }

    /**
     * Open the mic. A press passes no target: getUserMedia goes out at once,
     * the picked mic asked for by id and the default if it is gone. Nothing is
     * listed first, because listing devices waits on Electron's main thread
     * too, and a press is the moment that thread is busiest (lib/micFirst.js).
     * The background look passes the target it already read.
     */
    function _open(known) {
      if (live()) return Promise.resolve();
      if (opening) return opening;
      opening = (async () => {
        _close('to open again');
        const saved = env.savedId();
        // A press lists nothing (listing waits on main): the pick by id, else
        // the built-in mic the last look found (not on Auto-detect), and the
        // system default when neither opens. The background look passes the
        // target it already read.
        const ids = [];
        if (known) {
          if (known.id) ids.push(known.id);
        } else {
          if (saved && saved !== AUTO_MIC) ids.push(saved);
          if (saved !== AUTO_MIC && lookOwn && !ids.includes(lookOwn.deviceId)) ids.push(lookOwn.deviceId);
        }
        const tries = [...ids.map((id) => ({ deviceId: { exact: id } })), {}];
        const instead = (known && known.instead) || lookInstead;
        let lastErr;
        for (const extra of tries) {
          try {
            const s = await env.getUserMedia({ audio: { ...env.constraints, ...extra } });
            const t = s.getAudioTracks()[0];
            const st = (t && t.getSettings && t.getSettings()) || {};
            stream = s; track = t; openedAt = now();
            device = { label: (t && t.label) || (known && known.label) || '', groupId: st.groupId || (known && extra.deviceId ? known.groupId : '') || '' };
            _graph(s);
            if (t) {
              t.addEventListener('ended', () => {
                if (track !== t) return;
                log('[mic] the microphone went away');
                if (!busy) { _close('after the device ended'); setTimer(() => refresh('the device ended'), 1000); }
              });
            }
            const id = extra.deviceId && extra.deviceId.exact;
            const how = !id ? '' : id === saved ? ' (picked in Settings)'
              : ` (built-in, recommended${!instead ? '' : isBluetoothMic(instead) ? `; "${instead}" stays in music quality` : `; not "${instead}"`})`;
            log(`[mic] open: "${device.label}"${how}`);
            return;
          } catch (e) {
            lastErr = e;
            const id = extra.deviceId && extra.deviceId.exact;
            log(`[mic] ${!id ? 'default' : id === saved ? 'picked' : 'built-in'} mic failed: ${(e && e.name) || ''} ${(e && e.message) || ''}`);
          }
        }
        throw lastErr;
      })().finally(() => { opening = null; });
      return opening;
    }

    /**
     * A take wants the mic. Resolves once it is live; rejects with
     * getUserMedia's own error (the pill tells "No microphone found" from
     * "Mic access denied" by its name).
     * @returns {Promise<{stream: MediaStream, recordStream: MediaStream, cold: boolean, label: string, take: number}>}
     */
    async function acquire() {
      const id = ++takes;
      take = id; busy = true;
      _cancelIdle();
      const cold = !live();
      try {
        await _open();
      } catch (e) {
        if (take === id) { busy = false; take = 0; }
        throw e;
      }
      if (ctx && ctx.state === 'suspended' && ctx.resume) { try { await ctx.resume(); } catch { /* recorded as it comes */ } }
      return { stream, recordStream, cold, label: device ? device.label : '', take: id };
    }

    /**
     * The recorder is about to start: reach back to the key. Resolves with the
     * pre-roll in ms once the line has moved. The recorder must start AFTER
     * that: a recorder started in the same instant caught 10–20 ms of the live
     * sound before the jump reached its track, a blip from the future at the
     * head of the take. Waiting costs nothing, because the reach back grows by
     * the wait.
     */
    async function beginTake({ keyAt } = {}) {
      if (!delay) return 0;
      const pre = preRollMs({ keyAt, now: now() + SETTLE_MS, openedAt });
      try { delay.delayTime.setValueAtTime(pre / 1000, ctx.currentTime); } catch { delay.delayTime.value = pre / 1000; }
      await sleep(SETTLE_MS);
      return pre;
    }

    /** Take `id` is over: stay open if it should be ready, else close a little later. */
    async function endTake(id) {
      if (id !== undefined && id !== take) return;   // a take already over, ending late
      busy = false; take = 0;
      if (delay && ctx) { try { delay.delayTime.setValueAtTime(0, ctx.currentTime); } catch { /* next take sets it */ } }
      let inputs = {};
      try { inputs = (await env.policyInputs()) || {}; } catch { /* unread: not kept */ }
      if (busy) return;   // the next take started while this was asked
      lastPolicy = readyPolicy({ ...inputs, label: device ? device.label : '' });
      if (!stream) return;
      if (lastPolicy.keep) {
        log('[mic] kept ready');
      } else {
        _cancelIdle();
        idleTimer = setTimer(() => { idleTimer = null; if (!busy) _close(`after idle (${lastPolicy.why})`); }, IDLE_RELEASE_MS);
      }
      if (refreshAgain) refresh('after the take');
    }

    /**
     * Open it when it should be ready, close it when it should not. Never
     * during a take (that asks again when the take ends), and never opens a
     * mic just to learn what it is.
     */
    function refresh(why) {
      if (busy) { refreshAgain = true; return Promise.resolve(lastPolicy); }
      if (refreshing) { refreshAgain = true; return refreshing; }
      refreshAgain = false;
      refreshing = (async () => {
        let inputs = {};
        try { inputs = (await env.policyInputs()) || {}; } catch { /* unread: not kept */ }
        let devices = [];
        try { devices = await env.enumerateDevices(); } catch { /* nothing to compare */ }
        if (busy) { refreshAgain = true; return lastPolicy; }
        const target = targetMic(devices, env.savedId());
        if (devices.length) { lookOwn = ownMic(devices); lookInstead = targetMic(devices, '').instead || ''; }
        if (stream && devices.length && !sameDevice(device, target)) _close('because the microphone changed');
        if (stream) {
          lastPolicy = readyPolicy({ ...inputs, label: device ? device.label : '' });
          if (!lastPolicy.keep && !idleTimer) _close(`(${lastPolicy.why})`);
          return lastPolicy;
        }
        lastPolicy = readyPolicy({ ...inputs, label: target.label });
        if (lastPolicy.keep) {
          try { await _open(target); log(`[mic] ready (${why})`); } catch { /* the next take says what is wrong */ }
        }
        return lastPolicy;
      })().finally(() => {
        refreshing = null;
        if (refreshAgain && !busy) { refreshAgain = false; refresh('again'); }
      });
      return refreshing;
    }

    /** Main is about to resume music: let go of a mic that holds headphones in call mode. */
    function releaseForMusic() {
      if (busy || !stream || lastPolicy.keep) return false;
      _close('so the music resumes at full quality');
      return true;
    }

    /** Device changes, a different pick in Settings, and a slow look now and then. */
    function watch({ mediaDevices, window: win } = {}) {
      let settle = null;
      try {
        mediaDevices && mediaDevices.addEventListener('devicechange', () => {
          if (settle) clearTimer(settle);
          settle = setTimer(() => { settle = null; refresh('a device changed'); }, DEVICE_SETTLE_MS);
        });
      } catch { /* no device events: the slow look covers it */ }
      try {
        win && win.addEventListener('storage', (e) => { if (e.key === 'qm_mic_device') refresh('another mic was picked'); });
      } catch { /* no storage events */ }
      setTimer(function again() { refresh('a regular look'); setTimer(again, RECHECK_MS); }, RECHECK_MS);
    }

    return {
      acquire, beginTake, endTake, refresh, releaseForMusic, watch,
      release: (why) => { if (!busy) _close(why || ''); },
      isLive: live,
      status: () => ({ live: live(), label: device ? device.label : '', keep: lastPolicy.keep, why: lastPolicy.why }),
    };
  }

  /** An AudioContext that renders to no device; a plain one where that is not offered. */
  function quietContext(AC) {
    if (!AC) return null;
    try { return new AC({ sinkId: { type: 'none' } }); } catch { return new AC(); }
  }

  const API = {
    createReadyMic, readyPolicy, preRollMs, targetMic, sameDevice, isBluetoothMic, quietContext,
    PRE_ROLL_MAX_MS, PRE_ROLL_SAFETY_MS, SETTLE_MS, IDLE_RELEASE_MS,
    ownMic, AUTO_MIC,
    BLUETOOTH_RE, WIRELESS_RE, BUILT_IN_RE,   // src/shared/mic-watch.js keeps the same (mic-watch.test.js)
  };
  if (host) host.QMReadyMic = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis.window : undefined);
