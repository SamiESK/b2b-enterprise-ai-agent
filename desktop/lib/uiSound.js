'use strict';

const LADDER = Object.freeze({
  dictation:    Object.freeze({ lo: 220.00, hi: 329.63, gain: 0.23 }),
  command:      Object.freeze({ lo: 261.63, hi: 523.25, gain: 0.22 }),
  notification: Object.freeze({ lo: 659.25, hi: 880.00, gain: 0.175 }),
});

const GAP = 0.078;

const SEMI = (n) => Math.pow(2, n / 12);

const VOICE = Object.freeze({
  ambient: null,
  informational: Object.freeze({ k: 1, g: 1, tail: null }),
  actionable: Object.freeze({ k: 1, g: 1, tail: Object.freeze({ at: 0.14, k: SEMI(7), g: 0.72 }) }),
  failure: Object.freeze({ k: SEMI(-4), g: 1.05, tail: Object.freeze({ at: 0.12, k: SEMI(-3), g: 0.8 }) }),
});

const AMBIENT_AUDIBLE = Object.freeze({ k: SEMI(-5), g: 0.45, tail: null });


const _H = () => (typeof globalThis !== 'undefined' ? globalThis : {});
let _ctx = null;

function _audio() {
  try {
    const H = _H();
    if (!_ctx) {
      const C = H.AudioContext || H.webkitAudioContext;
      if (!C) return null;
      _ctx = new C();
    }
    if (_ctx.state === 'suspended') _ctx.resume();
    return _ctx;
  } catch { return null; }
}

function prime() {
  try {
    const ctx = _audio();
    if (!ctx) return false;
    return ctx.state === 'running';
  } catch { return false; }
}

const WARM_LEVEL = 1e-6;
const WARM_MS = 3000;
const HOLD_MAX_MS = 15 * 60 * 1000;
let _keep = null;
let _warmUntil = 0;
let _holdUntil = 0;
let _keepTimer = null;

function _keepAlive(ctx) {
  if (_keep) return true;
  try {
    let src;
    if (typeof ctx.createConstantSource === 'function') {
      src = ctx.createConstantSource();
      src.offset.value = WARM_LEVEL;
    } else {
      const b = ctx.createBuffer(1, 128, ctx.sampleRate);
      b.getChannelData(0).fill(WARM_LEVEL);
      src = ctx.createBufferSource();
      src.buffer = b;
      src.loop = true;
    }
    src.connect(ctx.destination);
    src.start();
    _keep = src;
    return true;
  } catch { return false; }
}

function _sleepWhenDone() {
  clearTimeout(_keepTimer);
  _keepTimer = null;
  const until = Math.max(_warmUntil, _holdUntil);
  const now = Date.now();
  if (until > now) {
    _keepTimer = setTimeout(_sleepWhenDone, until - now + 20);
    return;
  }
  _holdUntil = 0;
  if (_keep) {
    try { _keep.stop(); } catch { }
    try { _keep.disconnect(); } catch { }
    _keep = null;
  }
}

function warm(ms = WARM_MS) {
  const ctx = _audio();
  if (!ctx) return false;
  _warmUntil = Math.max(_warmUntil, Date.now() + Math.max(0, ms));
  const ok = _keepAlive(ctx);
  _sleepWhenDone();
  return ok;
}

function hold(on) {
  if (!on) {
    _holdUntil = 0;
    _sleepWhenDone();
    return false;
  }
  const ctx = _audio();
  if (!ctx) return false;
  _holdUntil = Date.now() + HOLD_MAX_MS;
  const ok = _keepAlive(ctx);
  _sleepWhenDone();
  return ok;
}

function isAwake() {
  return !!_keep;
}

function _tick(ctx, t0, f, gain, dur) {
  try {
    const n = Math.max(1, Math.floor(ctx.sampleRate * (dur || 0.003)));
    const buf = ctx.createBuffer(1, n, ctx.sampleRate);
    const d = buf.getChannelData(0);
    let s = 20250823;
    for (let i = 0; i < n; i++) {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      d[i] = ((s / 0x7fffffff) * 2 - 1) * (1 - i / n);
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass'; bp.frequency.value = f; bp.Q.value = 0.8;
    const g = ctx.createGain();
    g.gain.value = gain;
    src.connect(bp).connect(g).connect(ctx.destination);
    src.start(t0);
  } catch { }
}

function _osc(ctx, t0, o) {
  const n = ctx.createOscillator();
  n.type = 'sine';
  n.frequency.setValueAtTime(o.f, t0);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, o.gain), t0 + o.attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + o.attack + o.decay);
  n.connect(g).connect(ctx.destination);
  n.start(t0);
  n.stop(t0 + o.attack + o.decay + 0.02);
}

function _note(ctx, t0, f, gain, decay) {
  _tick(ctx, t0, f * 11, gain * 0.13, 0.003);
  _osc(ctx, t0, { f, gain, attack: 0.002, decay });
  _osc(ctx, t0, { f: f * 4, gain: gain * 0.17, attack: 0.002, decay: decay * 0.34 });
}

function _pair(ctx, t0, mode, opts) {
  const m = LADDER[mode] || LADDER.notification;
  const o = opts || {};
  const k = o.k || 1;
  const g = o.g || 1;
  const flip = !!o.down;
  const a = flip ? m.hi : m.lo;
  const b = flip ? m.lo : m.hi;
  _note(ctx, t0, a * k, m.gain * g * (flip ? 0.88 : 0.90), flip ? 0.18 : 0.20);
  _note(ctx, t0 + GAP, b * k, m.gain * g, flip ? 0.36 : 0.24);
  return GAP + (flip ? 0.38 : 0.26);
}

function play(mode, dir) {
  if (mode !== 'dictation' && mode !== 'command') return false;
  const ctx = _audio();
  if (!ctx) return false;
  try {
    _pair(ctx, ctx.currentTime + 0.01, mode, { down: dir !== 'start' });
    return true;
  } catch { return false; }
}

function notify(tier) {
  const spec = VOICE[tier] || (tier ? null : VOICE.informational);
  if (!spec) return false;
  const ctx = _audio();
  if (!ctx) return false;
  try {
    const t0 = ctx.currentTime + 0.01;
    _pair(ctx, t0, 'notification', { k: spec.k, g: spec.g });
    if (spec.tail) {
      _pair(ctx, t0 + spec.tail.at, 'notification', { k: spec.k * spec.tail.k, g: spec.g * spec.tail.g });
    }
    return true;
  } catch { return false; }
}

const SOUND = {
  LADDER, GAP, AMBIENT_AUDIBLE, SEMI,
  TIERS: VOICE,
  play, notify,
  prime,
  warm, hold, isAwake,
  _note, _pair,
};

const _host = typeof globalThis !== 'undefined' ? globalThis.window : undefined;
if (_host) _host.QMSound = SOUND;
if (_host && _host.document) {
  try {
    prime();
    _host.document.addEventListener('visibilitychange', () => { if (!_host.document.hidden) prime(); });
    _host.addEventListener('focus', prime);
    setInterval(prime, 15000);
  } catch { }
}
if (typeof module !== 'undefined' && module.exports) module.exports = SOUND;
