(function (host) {
  'use strict';

  const PRE_ROLL_MAX_MS = 600;
  const PRE_ROLL_SAFETY_MS = 30;
  const SETTLE_MS = 40;
  const IDLE_RELEASE_MS = 3000;
  const DEVICE_SETTLE_MS = 400;
  const RECHECK_MS = 60000;

  const BLUETOOTH_RE = /\(Bluetooth( LE)?\)|\bBluetooth\b|Hands-?Free|\bAG Audio\b|\bLE Audio\b/i;
  const WIRELESS_RE = /\b(AirPods|Powerbeats|Beats (Fit|Studio|Solo|Flex)|Galaxy Buds|Pixel Buds|Surface (Earbuds|Headphones)|W[HF]-1000XM\d|LinkBuds|QuietComfort|QC ?(35|45|Ultra)|Jabra Elite|Soundcore|Nothing Ear)/i;

  function isBluetoothMic(label) {
    const l = String(label || '');
    return BLUETOOTH_RE.test(l) || WIRELESS_RE.test(l);
  }

  function _bareLabel(label) {
    return String(label || '').replace(/^(Default|Communications)\s*-\s*/i, '').trim();
  }

  function readyPolicy({ enabled, access, onboarded, label } = {}) {
    if (enabled !== true) return { keep: false, why: 'off in Settings' };
    if (onboarded === false) return { keep: false, why: 'setup is not finished' };
    if (access !== 'granted') return { keep: false, why: `microphone access is ${access || 'unknown'}` };
    if (!label) return { keep: false, why: 'the microphone is not known yet' };
    if (isBluetoothMic(label)) return { keep: false, why: 'a Bluetooth headset (an open mic holds it in call quality)' };
    return { keep: true, why: 'ready' };
  }

  function preRollMs({ keyAt, now, openedAt }) {
    const key = Number.isFinite(keyAt) && keyAt > 0 ? keyAt : now;
    const toKey = now - key + PRE_ROLL_SAFETY_MS;
    const sinceOpen = Number.isFinite(openedAt) && openedAt > 0 ? now - openedAt : 0;
    return Math.max(0, Math.round(Math.min(toKey, sinceOpen, PRE_ROLL_MAX_MS)));
  }

  const BUILT_IN_RE = /\(Built-in\)|\bMicrophone Array\b/i;

  const AUTO_MIC = 'auto';

  function ownMic(devices) {
    return (Array.isArray(devices) ? devices : []).find((d) => d && d.kind === 'audioinput'
      && d.deviceId !== 'default' && d.deviceId !== 'communications'
      && BUILT_IN_RE.test(d.label || '') && !isBluetoothMic(d.label)) || null;
  }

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

  function sameDevice(open, target) {
    if (!open || !target) return false;
    if (open.groupId && target.groupId) return open.groupId === target.groupId;
    return !!target.label && _bareLabel(open.label) === _bareLabel(target.label);
  }

  function createReadyMic(env) {
    const now = env.now || (() => Date.now());
    const setTimer = env.setTimer || setTimeout;
    const clearTimer = env.clearTimer || clearTimeout;
    const sleep = env.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const log = env.log || (() => {});

    let stream = null, track = null, openedAt = 0, device = null;
    let ctx = null, delay = null, recordStream = null;
    let opening = null;
    let busy = false;
    let takes = 0, take = 0;
    let idleTimer = null;
    let refreshing = null, refreshAgain = false;
    let lastPolicy = { keep: false, why: 'not checked yet' };
    let lookOwn = null;
    let lookInstead = '';

    const live = () => !!(track && track.readyState === 'live' && recordStream);

    function _cancelIdle() {
      if (idleTimer) { clearTimer(idleTimer); idleTimer = null; }
    }

    function _close(why) {
      _cancelIdle();
      const had = !!stream;
      if (stream) { try { stream.getTracks().forEach((t) => t.stop()); } catch { } }
      if (ctx) { try { ctx.close(); } catch { } }
      stream = null; track = null; device = null; openedAt = 0;
      ctx = null; delay = null; recordStream = null;
      if (had) log(`[mic] released ${why}`);
    }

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

    function _open(known) {
      if (live()) return Promise.resolve();
      if (opening) return opening;
      opening = (async () => {
        _close('to open again');
        const saved = env.savedId();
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
      if (ctx && ctx.state === 'suspended' && ctx.resume) { try { await ctx.resume(); } catch { } }
      return { stream, recordStream, cold, label: device ? device.label : '', take: id };
    }

    async function beginTake({ keyAt } = {}) {
      if (!delay) return 0;
      const pre = preRollMs({ keyAt, now: now() + SETTLE_MS, openedAt });
      try { delay.delayTime.setValueAtTime(pre / 1000, ctx.currentTime); } catch { delay.delayTime.value = pre / 1000; }
      await sleep(SETTLE_MS);
      return pre;
    }

    async function endTake(id) {
      if (id !== undefined && id !== take) return;
      busy = false; take = 0;
      if (delay && ctx) { try { delay.delayTime.setValueAtTime(0, ctx.currentTime); } catch { } }
      let inputs = {};
      try { inputs = (await env.policyInputs()) || {}; } catch { }
      if (busy) return;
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

    function refresh(why) {
      if (busy) { refreshAgain = true; return Promise.resolve(lastPolicy); }
      if (refreshing) { refreshAgain = true; return refreshing; }
      refreshAgain = false;
      refreshing = (async () => {
        let inputs = {};
        try { inputs = (await env.policyInputs()) || {}; } catch { }
        let devices = [];
        try { devices = await env.enumerateDevices(); } catch { }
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
          try { await _open(target); log(`[mic] ready (${why})`); } catch { }
        }
        return lastPolicy;
      })().finally(() => {
        refreshing = null;
        if (refreshAgain && !busy) { refreshAgain = false; refresh('again'); }
      });
      return refreshing;
    }

    function releaseForMusic() {
      if (busy || !stream || lastPolicy.keep) return false;
      _close('so the music resumes at full quality');
      return true;
    }

    function watch({ mediaDevices, window: win } = {}) {
      let settle = null;
      try {
        mediaDevices && mediaDevices.addEventListener('devicechange', () => {
          if (settle) clearTimer(settle);
          settle = setTimer(() => { settle = null; refresh('a device changed'); }, DEVICE_SETTLE_MS);
        });
      } catch { }
      try {
        win && win.addEventListener('storage', (e) => { if (e.key === 'qm_mic_device') refresh('another mic was picked'); });
      } catch { }
      setTimer(function again() { refresh('a regular look'); setTimer(again, RECHECK_MS); }, RECHECK_MS);
    }

    return {
      acquire, beginTake, endTake, refresh, releaseForMusic, watch,
      release: (why) => { if (!busy) _close(why || ''); },
      isLive: live,
      status: () => ({ live: live(), label: device ? device.label : '', keep: lastPolicy.keep, why: lastPolicy.why }),
    };
  }

  function quietContext(AC) {
    if (!AC) return null;
    try { return new AC({ sinkId: { type: 'none' } }); } catch { return new AC(); }
  }

  const API = {
    createReadyMic, readyPolicy, preRollMs, targetMic, sameDevice, isBluetoothMic, quietContext,
    PRE_ROLL_MAX_MS, PRE_ROLL_SAFETY_MS, SETTLE_MS, IDLE_RELEASE_MS,
    ownMic, AUTO_MIC,
    BLUETOOTH_RE, WIRELESS_RE, BUILT_IN_RE,
  };
  if (host) host.QMReadyMic = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis.window : undefined);
