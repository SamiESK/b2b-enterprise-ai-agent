'use strict';
/**
 * uiSound — the app's voice. ONE instrument, eight things to say.
 *
 * ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
 * The app used to own two sampled sounds, `Activate.m4a` and `Deactivate.m4a`,
 * played from two places, and they had three problems:
 *   · DICTATION AND COMMAND WERE IDENTICAL. `startRec()` played the same
 *     Activate whatever `window._pillMode` said, so "I am transcribing you" and
 *     "I am about to go and think" sounded the same.
 *   · NOTHING MARKED COMPLETION. Deactivate means "the mic closed", not "your
 *     answer is ready" — and by the time the answer lands you have looked away,
 *     which is the whole reason you handed the work off.
 *   · THE NOTIFICATION had a third, unrelated voice.
 *
 * ── THE GRAMMAR ─────────────────────────────────────────────────────────────
 * Every sound in the app is TWO NOTES of the same instrument. What tells them
 * apart is REGISTER and INTERVAL, never character — so nothing has to be
 * learned, and nothing can be confused with anything else:
 *
 *     dictation      A3 → E4    a perfect fifth,  low   — the plain mode
 *     command        C4 → C5    an octave,        mid   — the mode that thinks
 *     notification   E5 → A5    a perfect fourth, high  — something arrived
 *
 * UP opens, DOWN finishes, and a DOWN's landing note rings longer because
 * settling takes longer than starting. That is the entire rule.
 *
 * ── THE INSTRUMENT: WOOD ────────────────────────────────────────────────────
 * A mallet on a bar — a pure fundamental, a fourth harmonic over it at a
 * seventh of the weight, and a tick of contact. Chosen from a bench of eleven.
 * It is the ONLY place a timbre is defined: change `_note` and all eight sounds
 * change together, which is exactly why they cannot drift apart.
 *
 * ── SYNTHESISED, NOT SAMPLED ────────────────────────────────────────────────
 * No asset in `build.files`, no `new Audio()` decode stall on the first sound
 * of a session, and eight sounds out of one function instead of eight .m4a
 * files to keep in tune with each other.
 *
 * ── HOW IT IS LOADED ────────────────────────────────────────────────────────
 * The same dual life as `lib/pillNotify.js`: `<script src>` into the strip's
 * window (publishing `window.QMSound`, which both the classic `floating-btn.js`
 * and the bundled `src/strip/*` modules read), and `module.exports` for the
 * tests. Nothing here touches the DOM, and every entry point is safe to call
 * when there is no Web Audio at all — a missing AudioContext costs the sound,
 * never the action.
 */

// ── the ladder ──────────────────────────────────────────────────────────────
//
// GAINS ARE HALVED FROM THE ORIGINAL SET (0.46 / 0.44 / 0.35). Every sound the
// app makes passes through `_pair`, which scales by the mode's `gain` here, so
// this table is the app's volume — dictation start/stop, command start/stop,
// and all four notification tiers with their tails.
//
// Halved in AMPLITUDE, which is what a volume control at 50% does; it is about
// -6 dB, and perceived loudness falls by rather less than half (roughly -10 dB
// for that). If it still reads as loud, halve again here rather than reaching
// for the per-tier `g` multipliers in VOICE — those carry the RELATIVE shape of
// the four tiers, and bending them to fix overall level would flatten the
// inflection that tells them apart.
//
// The relationships are the part that must survive any change: notification
// sits above both modes in pitch and BELOW both in gain (it interrupts, so it
// asks for less), and the three intervals are distinct. The tests assert those
// ratios rather than these numbers, so the table can be re-levelled freely.
const LADDER = Object.freeze({
  dictation:    Object.freeze({ lo: 220.00, hi: 329.63, gain: 0.23 }),   // A3 → E4
  command:      Object.freeze({ lo: 261.63, hi: 523.25, gain: 0.22 }),   // C4 → C5
  notification: Object.freeze({ lo: 659.25, hi: 880.00, gain: 0.175 }),  // E5 → A5
});

/** Between the two notes. Short enough to read as one gesture rather than two
 *  events, long enough that the interval is audible. */
const GAP = 0.078;

const SEMI = (n) => Math.pow(2, n / 12);

/**
 * The four notification tiers. ONE IDENTITY, FOUR INFLECTIONS — the tier
 * changes pitch and weight, never character, so the user learns one sound and
 * reads four meanings from it.
 *
 * AMBIENT IS SILENT, by design and not by omission. It is most notifications
 * ("added a word to your dictionary") and the one tier that deliberately takes
 * no rung on the surface — a chime on every one of those is how an app teaches
 * you to mute it, which costs you the three that mattered. The tier that takes
 * no rung takes no ear. (`AMBIENT_AUDIBLE` below is what it would be.)
 */
const VOICE = Object.freeze({
  ambient: null,
  informational: Object.freeze({ k: 1, g: 1, tail: null }),
  // A LIFT — the pair again a fifth up, 140ms later. An unanswered question
  // should sound like one, and up is how a question ends.
  actionable: Object.freeze({ k: 1, g: 1, tail: Object.freeze({ at: 0.14, k: SEMI(7), g: 0.72 }) }),
  // A FALL — down a major third, tail dropping a further minor third, landing a
  // fifth below where it started.
  failure: Object.freeze({ k: SEMI(-4), g: 1.05, tail: Object.freeze({ at: 0.12, k: SEMI(-3), g: 0.8 }) }),
});

/** What ambient WOULD be if it were ever turned on: down a fourth, at 45%
 *  weight — the smallest thing the family can say and still be recognised. */
const AMBIENT_AUDIBLE = Object.freeze({ k: SEMI(-5), g: 0.45, tail: null });

// ── the engine ──────────────────────────────────────────────────────────────

const _H = () => (typeof globalThis !== 'undefined' ? globalThis : {});
let _ctx = null;

/** Built on demand, and never on a page with no Web Audio. A refused or missing
 *  AudioContext must not cost the action the sound belongs to. */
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

/**
 * WHY THE FIRST SOUND WAS LATE, SOMETIMES.
 *
 * Two costs used to land on the keystroke that starts a dictation. Building the
 * AudioContext, once per session — and `resume()`, which is ASYNCHRONOUS and
 * which Chromium makes necessary far more often than once: it suspends the
 * AudioContext of a window it considers hidden or occluded, and the pill is a
 * background window essentially all of the time. So the context goes to sleep
 * between dictations and the next `play()` schedules its notes against a
 * context that is still waking up.
 *
 * That is the "delayed, but not every time" shape exactly: it is late whenever
 * the context happened to be suspended, and instant whenever it was not.
 *
 * `prime()` moves both costs off the keystroke. Call it at load and again
 * whenever the app might have been backgrounded — it is idempotent, it never
 * throws, and it is never awaited, because a sound that has to be waited for is
 * the thing being fixed.
 */
function prime() {
  try {
    const ctx = _audio();
    if (!ctx) return false;
    return ctx.state === 'running';
  } catch { return false; }
}

/**
 * WHY THE SOUND WAS STILL LATE, AFTER prime().
 *
 * prime() keeps the AudioContext RUNNING, and that was not the whole story.
 * Chromium's Web Audio stops the real output device after about 30 seconds of
 * exact silence (media::SilentSinkSuspender) and renders into nothing instead,
 * while the context goes on reporting 'running'. The next sound brings the
 * device back and waits for it: tens of milliseconds on built-in speakers, a
 * good deal more on Bluetooth. The app is silent for far longer than 30 seconds
 * between dictations, so the start sound paid for that on most presses, and the
 * stop sound did on any recording longer than 30 seconds. prime() could not
 * see it: there was nothing suspended to resume.
 *
 * So the output is kept awake exactly when a sound is about to be wanted:
 *   · warm(ms): main sends `sound-warm` the moment a hotkey's modifier goes
 *     down (the Option of Option+Z), a beat before the hotkey itself lands;
 *   · hold(on): for the whole of a recording, so the stop sound is ready too.
 * "Awake" is a constant -120 dB offset: not zero, which is all the suspender
 * looks at, and far below anything a speaker can reproduce. It runs only in
 * those windows and never all the time: an output held open for good keeps
 * Bluetooth headphones streaming and costs battery for nothing.
 */
const WARM_LEVEL = 1e-6;              // -120 dBFS
const WARM_MS = 3000;
const HOLD_MAX_MS = 15 * 60 * 1000;   // a hold nobody released lets go anyway
let _keep = null;                     // the source keeping the output awake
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

/** Let the output sleep once nothing wants it awake; until then, look again then. */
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
    try { _keep.stop(); } catch { /* already stopped */ }
    try { _keep.disconnect(); } catch { /* already gone */ }
    _keep = null;
  }
}

/** Keep the output awake for `ms` (extending, never shortening). */
function warm(ms = WARM_MS) {
  const ctx = _audio();
  if (!ctx) return false;
  _warmUntil = Math.max(_warmUntil, Date.now() + Math.max(0, ms));
  const ok = _keepAlive(ctx);
  _sleepWhenDone();
  return ok;
}

/** Keep the output awake for as long as a recording runs: hold(true) … hold(false). */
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

/** Was the output being kept awake? For the timing log: 'warm' or 'cold'. */
function isAwake() {
  return !!_keep;
}

/** A deterministic noise burst — the CONTACT. Every physical sound starts with
 *  one; without it a synthesised tone reads as a beep rather than as something
 *  touching something. The sequence is FIXED, so every play is identical. */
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
  } catch { /* a dropped partial is not worth losing the note over */ }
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

/**
 * ONE NOTE OF THE INSTRUMENT — and the only place a timbre is defined.
 *
 * WOOD: a mallet on a bar. Fundamental, a fourth harmonic at a seventh of the
 * weight and a third of the length, and a bright tick of contact. Swap the body
 * of this function and all eight of the app's sounds change together.
 */
function _note(ctx, t0, f, gain, decay) {
  _tick(ctx, t0, f * 11, gain * 0.13, 0.003);
  _osc(ctx, t0, { f, gain, attack: 0.002, decay });
  _osc(ctx, t0, { f: f * 4, gain: gain * 0.17, attack: 0.002, decay: decay * 0.34 });
}

/**
 * The two-note gesture. `k` transposes, `g` scales the weight, `down` flips the
 * direction — every sound in the app is this function with different arguments,
 * which is why a moment can never drift out of tune with the rest.
 */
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

/**
 * A mode opening or finishing.
 *
 * @param {'dictation'|'command'} mode
 * @param {'start'|'done'} dir  'start' rises, anything else falls
 * @returns {boolean} did it actually play?
 */
function play(mode, dir) {
  if (mode !== 'dictation' && mode !== 'command') return false;
  const ctx = _audio();
  if (!ctx) return false;
  try {
    _pair(ctx, ctx.currentTime + 0.01, mode, { down: dir !== 'start' });
    return true;
  } catch { return false; }
}

/**
 * A notification, at its tier's inflection.
 *
 * @param {string} tier  ambient | informational | actionable | failure
 * @returns {boolean} false for ambient (silent by design) and for a page with
 *   no Web Audio — both are normal, neither is an error.
 */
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
  /** The per-tier inflection table. Named VOICE here, exported as TIERS —
   *  see the note below on why the top-level name cannot be TIERS. */
  TIERS: VOICE,
  play, notify,
  /** Warm the AudioContext so the next play() is instant — see prime(). */
  prime,
  /** Keep the output device awake: a beat before a hotkey, and through a
   *  recording — see warm(). */
  warm, hold, isAwake,
  /** Testing only — the engine is otherwise entirely internal. */
  _note, _pair,
};

// The dual life: `window.QMSound` for the strip's classic scripts AND its
// bundled modules, `module.exports` for the tests. Nothing is installed and
// nothing is touched merely by loading this file.
// ── NAMES THAT CANNOT BE SHARED ──────────────────────────────────────────────
//
// This file and lib/pillNotify.js are both classic `<script src>` tags in
// mini-strip.html, and every classic script in a document shares ONE global
// lexical scope. A top-level `const` declared here therefore collides with the
// same name declared there — and a lexical redeclaration is a SyntaxError that
// kills the ENTIRE later file before its first line runs.
//
// That is not hypothetical. `TIERS`, `API` and `_win` were declared in both.
// uiSound loads first, so pillNotify.js never parsed, `window.QMNotify` was
// never defined, and every pill notification for months was dropped by a
// renderer that could not have drawn one. Nothing in the terminal said so until
// the renderer's console was forwarded.
//
// So the names here are deliberately specific to this file — VOICE, SOUND,
// _host — and a test walks every classic script in mini-strip.html to make sure
// no two of them ever declare the same top-level name again.
const _host = typeof globalThis !== 'undefined' ? globalThis.window : undefined;
if (_host) _host.QMSound = SOUND;
// Warm on load, and again whenever the window comes back — those are exactly
// the moments Chromium suspends and resumes an AudioContext, and priming here
// means no keystroke ever pays for the wake-up. Wrapped because a document
// without these APIs (a test, a worker) must still load this file.
if (_host && _host.document) {
  try {
    prime();
    _host.document.addEventListener('visibilitychange', () => { if (!_host.document.hidden) prime(); });
    _host.addEventListener('focus', prime);
    // Belt and braces for a window that is never focused and never formally
    // hidden — which is the pill's entire existence. Cheap: prime() is a state
    // read and, at most, one resume() on an already-built context.
    setInterval(prime, 15000);
  } catch { /* no sound is survivable; a throw here is not */ }
}
if (typeof module !== 'undefined' && module.exports) module.exports = SOUND;
