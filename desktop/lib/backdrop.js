'use strict';

/**
 * backdrop — the app's ONE door to `native/qm-backdrop`.
 *
 * ── THE RULE ────────────────────────────────────────────────────────────────
 * This is the only file in the application permitted to
 * `require('../native/qm-backdrop')`. Everything else asks this module. There
 * is a unit test that fails if a second `require` of it appears anywhere in the
 * app tree.
 *
 * Why a choke point rather than requiring it where it is used:
 *
 *  1. The addon is OPTIONAL and frequently absent. It is deliberately not an
 *     npm dependency (so a root `npm install` can never auto-build it against
 *     Node's headers instead of Electron's), its `prebuilds/` are gitignored,
 *     and CI installs with `--ignore-scripts`. On macOS and Linux nothing is
 *     even compiled. So on most machines that `require` THROWS, and every call
 *     site would otherwise need its own try/catch. One try/catch, here.
 *
 *  2. "Is this window using the native shape engine?" must be answered
 *     identically everywhere, and must not change under a running morph. See
 *     `isNativeShape()`.
 *
 *  3. There must be exactly one kill switch for native window effects. A user
 *     who turned glass off because the app was crashing must not get half of
 *     it back — see the kill-switch section.
 *
 * ── SILENCE ON THE MISSING PATH ─────────────────────────────────────────────
 * Loading this module on macOS/Linux/CI with the `.node` absent is the NORMAL
 * case, not an error. It must not log, warn, or throw. The load failure is
 * recorded and surfaced through `diagnostics()`, which is the thing worth
 * logging once at startup.
 *
 * ── WHO CALLS THIS ──────────────────────────────────────────────────────────
 * `lib/windowManager.js` attaches the backdrop to the pill/strip window at its
 * `ready-to-show` and detaches on close (migration step 2 — ATTACH ONLY: the
 * window-bounds morph still runs unchanged, and the visual's
 * RelativeSizeAdjustment tracks it). Every "does the compositor own this
 * window's glass?" branch there goes through `isNativeShape(win)`; nothing
 * re-derives the verdict from `process.platform`. `main.js` forwards the kill
 * switch and feeds the crash breaker. The load outcome is NOT logged from here
 * — this comment used to claim `main.js` logged `diagnostics()` at startup and
 * nothing ever did, so a failed load was completely silent. The facade now
 * reports its own verdict (see `_ensureAddon` in native/qm-backdrop/index.js);
 * a diagnostic that depends on a caller remembering to call it is a diagnostic
 * that isn't there when it's needed.
 *
 * The whole step reverts with `QM_BACKDROP=0` — see the opt-out below.
 */

// ── the single require ──────────────────────────────────────────────────────
//
// Kept inside a try/catch and never re-attempted: a failure here is structural
// (wrong platform, no binary, wrong ABI), not transient, so retrying on every
// call would only add cost to the path that is already known to be dead.
//
// Written as a STATIC literal, not a computed path: it is the string the
// single-require test greps for, and the string a future reader greps for.
let bd = null;
let loadError = null;
try {
  bd = require('../native/qm-backdrop');
} catch (e) {
  bd = null;
  loadError = e && e.message ? e.message : String(e);
}

// The platforms with a native shaped-material implementation behind
// native/qm-backdrop. Both go through the SAME contract, so this file — the
// app's single choke point — never branches on which one is live. That is the
// property that let macOS join without touching windowManager's morph at all.
//   win32  Windows.UI.Composition + acrylic + RectangleClip
//   darwin NSVisualEffectView + an animated CALayer mask
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const SUPPORTED_PLATFORM = IS_WIN || IS_MAC;

// ── kill switch ─────────────────────────────────────────────────────────────
//
// THE SAME SWITCH `lib/windowManager.js` uses for its koffi/WCA glass path —
// not a second one:
//   · `QM_NO_NATIVE_GLASS=1` read at load time (identical initialiser),
//   · the `disableNativeGlass` store key, which `main.js` forwards via
//     `windowManager.setGlassDisabled(store.get('disableNativeGlass', false))`.
//
// TWO WAYS THE STORE KEY REACHES US, deliberately:
//
//   a) main.js calls `backdrop.setDisabled(...)` next to its existing
//      `windowManager.setGlassDisabled(...)` call. That is the wiring to add
//      when this module is first used (main.js is not owned by this change).
//
//   b) Failing that, `isDisabled()` reads windowManager's own
//      `isGlassDisabled()` — but ONLY out of `require.cache`, never by
//      require()ing it. windowManager pulls in electron, koffi and most of the
//      app; requiring it from here would both invert the dependency direction
//      and risk a cycle once windowManager starts calling into this file. A
//      cache read is free, cannot load anything, and cannot cycle: if the
//      module is not loaded, we simply do not know and fall through.
//
// (b) means the tray toggle already disables the backdrop even before (a) is
// wired, which is the safe default for a switch whose whole purpose is
// crash mitigation.
let _disabled = process.env.QM_NO_NATIVE_GLASS === '1';

// ── the migration opt-out ───────────────────────────────────────────────────
//
// `QM_BACKDROP=0` forces the app back onto the OLD koffi/WCA glass path even on
// a machine where the addon loaded fine. It is the one-flag revert for the
// composition-backdrop migration: with it set, `isNativeShape()` is false for
// every window, so every gate in `lib/windowManager.js` falls through to the
// code that shipped before.
//
// DELIBERATELY NOT `_disabled`, for two reasons:
//
//   · `_disabled` is the SHARED kill switch — "no native window effects at
//     all". This flag is narrower: no BACKDROP, but WCA acrylic still paints.
//     Folding them together would mean opting out of the migration also turned
//     the strip's glass off entirely, which is the opposite of a safe revert.
//   · `_disabled` is writable (`setDisabled(false)` from main.js on every boot,
//     driven by the store key). An env flag routed through it would be cleared
//     by the first store read, i.e. it would work exactly until main.js is
//     wired — which is now.
//
// Read once at load: it selects an engine, and an engine must not change under
// a running morph (see `isNativeShape`).
const _optOut = process.env.QM_BACKDROP === '0';
// QM_BACKDROP=1 is the ESCAPE HATCH: force the composition engine on even if
// the crash breaker has tripped. Without it a tripped breaker is unrecoverable
// without deleting the session stamp by hand, which is a terrible thing to
// discover while trying to test the feature.
const _forceOn = process.env.QM_BACKDROP === '1';

// Is this a packaged build? A dev run ends with Ctrl+C or a supervisor restart,
// and BOTH look identical to a crash from the session stamp's point of view —
// so arming the breaker in dev means it trips within two restarts of ordinary
// work and then stays tripped. The breaker exists for the 0xc0000005-class
// failure the koffi path documents, which is a packaged-build concern.
function _isPackaged() {
  try { return !!require('electron').app.isPackaged; } catch { return false; }
}

// Sticky disable from the crash breaker. Separate from `_disabled` because it
// must NOT be clearable by `setDisabled(false)`: the breaker fires precisely
// when something else in the process is re-enabling things it should not.
let _forcedOff = false;
let _forcedReason = null;

function _wmGlassDisabled() {
  try {
    const id = require.resolve('./windowManager');
    const mod = require.cache[id];
    const wm = mod && mod.exports;
    if (wm && typeof wm.isGlassDisabled === 'function') return !!wm.isGlassDisabled();
  } catch { /* not resolvable / not loaded — unknowable, not an error */ }
  return null;
}

/** True when native window effects are off for ANY reason. */
function isDisabled() {
  if (_forcedOff || _disabled) return true;
  return _wmGlassDisabled() === true;
}

/**
 * Mirror of `windowManager.setGlassDisabled()`. Call both from the same place.
 *
 * Disabling DETACHES everything already attached — otherwise "safe mode" leaves
 * live composition targets on the very windows it was meant to strip them from.
 */
function setDisabled(v) {
  _disabled = !!v;
  if (_disabled) {
    console.log('[backdrop] native glass DISABLED (safe mode)');
    detachAll();
  }
  try { if (bd && typeof bd.setDisabled === 'function') bd.setDisabled(isDisabled()); } catch { /* a kill switch never throws */ }
}

/**
 * Turn the backdrop off for the rest of the session and say why, permanently.
 * Unlike `setDisabled(false)`, nothing can undo this.
 */
function forceDisable(reason) {
  if (_forcedOff) return { ok: true, alreadyForced: true, reason: _forcedReason };
  _forcedOff = true;
  _forcedReason = reason || 'unspecified';
  const line = `[backdrop] FORCE-DISABLED: ${_forcedReason}`;
  // crashLog's syncLog flushes to disk before the next instruction runs, which
  // is the only kind of logging that survives the native crash this is
  // defending against. Best-effort: it is optional, and never fatal.
  try { require('./crashLog').syncLog(line); } catch { /* ignore */ }
  try { console.warn(line); } catch { /* ignore */ }
  detachAll();
  try { if (bd && typeof bd.setDisabled === 'function') bd.setDisabled(true); } catch { /* ignore */ }
  return { ok: true, forced: true, reason: _forcedReason };
}

/** Why the breaker fired, or null. */
function forcedReason() { return _forcedOff ? _forcedReason : null; }

// ── crash breaker ───────────────────────────────────────────────────────────
//
// The backdrop is a COM/DirectComposition tree living inside Electron's own
// compositor. When that kind of code goes wrong it does not throw — it takes
// the process down with an access violation, before any JS handler runs. The
// existing koffi glass path already has that history (0xc0000005 in ntdll on
// some Win11 24H2 machines), which is why the kill switch exists at all. A
// user should not have to find the tray toggle to escape a boot loop.
//
// THRESHOLD 2, not 1: a single dirty session is routine (task-kill, a forced
// reboot, power loss, a developer hitting stop). Disabling a visual feature on
// one of those would be a permanent regression paid by everyone for a
// non-event. Two CONSECUTIVE dirty sessions is a pattern.
const CRASH_BREAKER_THRESHOLD = 2;

/**
 * Feed the boot-time session outcome in and let the breaker decide.
 *
 * Call once at startup with what `lib/crashLog.checkAndArmSessionStamp()`
 * returned:
 *
 *     const outcome = require('./lib/crashLog').checkAndArmSessionStamp();
 *     require('./lib/backdrop').noteLaunchOutcome(outcome);
 *
 * ── WHAT CRASHLOG CAN AND CANNOT TELL US TODAY ──────────────────────────────
 * `checkAndArmSessionStamp()` returns `{ prevClean, prevStartedAt }` — the
 * clean/dirty flag of the ONE previous session. `session-stamp.json` is
 * overwritten at every boot, so nothing carries a streak across launches, and
 * the function is destructive (it re-arms the stamp) so it cannot be probed
 * twice to reconstruct one.
 *
 * That means the two-launch rule cannot be fully armed from outside crashLog.
 * This module does NOT hack around it — crashLog.js is not owned by this change
 * and a second stamp file would be a second source of truth for the same fact.
 * Instead:
 *
 *   · If the caller can supply a streak (`dirtyStreak`), the breaker uses it and
 *     works exactly as specified.
 *   · With only `prevClean` available, one dirty session counts as a streak of
 *     1 — recorded, logged, and BELOW the threshold, so nothing is disabled.
 *   · `forceDisable(reason)` is exported so any owner of better information can
 *     trip the breaker directly.
 *
 * TO FULLY ARM IT, crashLog.js needs one field: carry a counter through
 * `session-stamp.json` — on a dirty previous session write
 * `dirtyStreak: prev.dirtyStreak + 1`, on a clean one write 0 — and return it
 * from `checkAndArmSessionStamp()`. It is a ~3-line change in a file this
 * change does not own; whoever owns crashLog.js should make it, after which
 * this function needs no edit at all because it already reads the field.
 *
 * @param {{prevClean?:boolean|null, dirtyStreak?:number}} outcome
 * @returns {{streak:number, tripped:boolean, known:boolean}}
 */
function noteLaunchOutcome(outcome, opts) {
  const o = outcome && typeof outcome === 'object' ? outcome : {};
  // `packaged` is injectable so both branches are testable: outside Electron
  // `require('electron')` yields a path string, so _isPackaged() is always
  // false and the armed path would never be exercised.
  const packaged = (opts && typeof opts.packaged === 'boolean') ? opts.packaged : _isPackaged();
  const known = Number.isFinite(o.dirtyStreak);
  const streak = known
    ? Math.max(0, Math.floor(o.dirtyStreak))
    : (o.prevClean === false ? 1 : 0);

  if (streak >= CRASH_BREAKER_THRESHOLD) {
    if (_forceOn) {
      try { console.warn(`[backdrop] crash breaker would have tripped (${streak} unclean shutdowns) — overridden by QM_BACKDROP=1`); } catch { /* ignore */ }
      return { streak, tripped: false, known, overridden: true };
    }
    if (!packaged) {
      try { console.warn(`[backdrop] crash breaker NOT armed in a dev build (${streak} unclean shutdowns — Ctrl+C is indistinguishable from a crash here). Use QM_BACKDROP=0 to force the old WCA path.`); } catch { /* ignore */ }
      return { streak, tripped: false, known, devSkipped: true };
    }
    forceDisable(`${streak} consecutive unclean shutdowns (threshold ${CRASH_BREAKER_THRESHOLD})`);
    return { streak, tripped: true, known };
  }
  if (streak > 0 && !known) {
    // Worth a breadcrumb even though it changes nothing: if the NEXT launch is
    // also dirty, this line is the evidence that the streak was real.
    try {
      require('./crashLog').syncLog(
        '[backdrop] previous session ended uncleanly; breaker needs ' +
        `${CRASH_BREAKER_THRESHOLD} consecutive (crashLog does not track a streak — see noteLaunchOutcome)`,
      );
    } catch { /* ignore */ }
  }
  return { streak, tripped: false, known };
}

// ── per-window native-shape verdict ─────────────────────────────────────────
//
// `isNativeShape(win)` answers "does the compositor own this window's shape, or
// does the OS window bounds tween own it?" — and the two engines are mutually
// exclusive. It is computed ONCE, at attach, and cached.
//
// WHY CACHED, EMPHATICALLY: a morph reads this to pick an engine, and then runs
// for ~500ms. If the answer were re-derived on every call it could flip
// mid-animation — `bd.isSupported()` consults the addon's capabilities, the
// kill switch can be toggled from the tray at any instant, and a window can be
// destroyed under us. A flip halfway through leaves the window bounds frozen at
// an intermediate size with a clip animating inside it, or the reverse: the
// window snapping to full size while the clip is still a pill. Neither recovers
// on its own. The verdict is therefore a fact about an ATTACHED window,
// established at attach time, and it is only ever removed — never recomputed —
// by detach, by the kill switch, or by the window closing.
const _nativeShape = new Map();   // BrowserWindow.id -> true

function _winId(win) {
  try {
    if (!win) return null;
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return null;
    return typeof win.id === 'number' ? win.id : null;
  } catch {
    return null;
  }
}

/** Everything except the per-window part: platform, load, capability, switch. */
function _engineAvailable() {
  if (!SUPPORTED_PLATFORM) return false;
  if (!bd) return false;
  if (_optOut && !_forceOn) return false;
  if (isDisabled()) return false;
  try {
    return bd.isSupported() === true;
  } catch {
    return false;
  }
}

/**
 * True only when ALL of these held at attach time and the window is still
 * attached: win32 · the addon loaded · `bd.isSupported()` · the kill switch is
 * off · `attach()` returned ok FOR THIS WINDOW.
 *
 * A window that was never attached is false. Cached — see above.
 */
function isNativeShape(win) {
  const id = _winId(win);
  if (id == null) return false;
  return _nativeShape.get(id) === true;
}

/** Every window currently on the native shape engine (ids). Diagnostics only. */
function nativeShapeWindowIds() {
  return Array.from(_nativeShape.keys());
}

// ── pass-throughs ───────────────────────────────────────────────────────────
//
// Every one is a safe no-op returning `{ ok: false, reason }` when the engine is
// unavailable, so a caller may fire and forget. `reason` is preserved from the
// native layer where there is one, because "it silently did nothing" is the
// failure mode this whole subsystem is built to avoid.

function _unavailable() {
  if (!SUPPORTED_PLATFORM) return { ok: false, reason: 'unsupported-platform', platform: process.platform };
  if (!bd) return { ok: false, reason: 'addon-not-loaded', loadError };
  if (_optOut && !_forceOn) return { ok: false, reason: 'opt-out', flag: 'QM_BACKDROP=0' };
  if (isDisabled()) return { ok: false, reason: 'disabled', forced: _forcedReason || undefined };
  return null;
}

function _call(fn, ...args) {
  const bad = _unavailable();
  if (bad) return bad;
  try {
    const res = bd[fn](...args);
    return res || { ok: false, reason: 'no-result' };
  } catch (e) {
    // The native layer is written not to throw; this is the last net, so a
    // surprise cannot take a window down over a cosmetic effect.
    return { ok: false, reason: 'native-threw', detail: e && e.message ? e.message : String(e) };
  }
}

/**
 * Claim the window's composition backdrop. THIS is where the per-window verdict
 * is established — nothing else writes the cache.
 */
function attach(win, opts) {
  const id = _winId(win);
  if (id != null) _nativeShape.delete(id);          // a re-attach re-decides
  if (!_engineAvailable()) return _unavailable() || { ok: false, reason: 'unsupported' };

  const res = _call('attach', win, opts);
  if (res && res.ok && id != null) {
    _nativeShape.set(id, true);
    // Drop the verdict when the HWND goes away. 'closed', never 'close': a
    // 'close' can be prevented (overlay surfaces hide on close) and clearing
    // there would strand a re-shown window on the wrong engine for the rest of
    // the session.
    try { win.once('closed', () => { _nativeShape.delete(id); }); } catch { /* ignore */ }
  }
  return res;
}

/**
 * THE GLASS NEEDS A GROUND OF ITS OWN.
 *
 * Windows acrylic tints whatever is BEHIND the window. Over a dark desktop that
 * lands somewhere dark and the app's light text reads fine; over a white page —
 * a bank statement, a doc, a bright IDE — the acrylic lands near-white and the
 * surface all but disappears, taking the text with it. Every `body.qm-glass`
 * rule in the CSS sets `background: transparent !important` (deliberately: the
 * DOM fill was the "second thing being rendered"), so on that path there is no
 * DOM ground left to catch the difference. The material IS the surface.
 *
 * The native module already has the right lever — a colour sprite ABOVE the
 * backdrop brush and INSIDE the same rounded-rect clip, so it moves, morphs and
 * corners with the acrylic and can never become a second object. It has simply
 * never been passed: all four call sites say `setMaterial(win, 'acrylic')`.
 *
 * So the default lives here rather than at those four call sites, for the same
 * reason `MEASURED_RUNGS` does: four copies of one constant is four chances to
 * drift. A caller that genuinely wants no tint passes `tint: null`.
 *
 * WINDOWS ONLY. macOS gets its ground from the NSVisualEffectView material
 * itself (dark-aqua `.hudWindow` is already opaque-ish and reads correctly over
 * white — the field screenshots bear that out), and `vibrancy.mm` has no tint
 * layer at all. Applying one there would be a second darkening on top of a
 * material that already has one.
 */
//
// HOW DARK? This is the one number in the subsystem that cannot be derived —
// it is a trade against a backdrop nobody controls. Too light and the surface
// vanishes over a white page (the bug); too heavy and it stops being glass over
// a dark one, which is the whole point of the material.
//
// 0.62 over white lands near #4a4a4d — light text clears 6:1 — and over a dark
// desktop still transmits plenty of hue. Windows' own acrylic recipe solves
// this more cleverly with a LUMINOSITY layer that normalises the backdrop's
// brightness before tinting, so the result is stable at either extreme; this
// module composites a plain colour sprite over a backdrop brush and has no
// such layer, so one value has to serve both ends.
//
// Overridable at runtime (`QM_GLASS_TINT=r,g,b,a`) because it is a judgement
// about pixels on a machine I cannot see: dialling it should cost one restart,
// not a round trip.
function _tintFromEnv() {
  const raw = String(process.env.QM_GLASS_TINT || '').trim();
  if (!raw) return null;
  const p = raw.split(',').map((n) => Number(n.trim()));
  if (p.length < 3 || p.some((n) => !Number.isFinite(n))) {
    console.warn(`[backdrop] ignoring QM_GLASS_TINT="${raw}" — expected r,g,b[,a]`);
    return null;
  }
  const t = { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  console.log(`[backdrop] glass tint overridden by QM_GLASS_TINT: ${JSON.stringify(t)}`);
  return t;
}
//
// ── MATCHED TO THE MAIN WINDOW, WHICH IS THE POINT ───────────────────────────
//
// Reported twice: "the mini strip is a different colour than the main app."
// On Windows the two windows glass themselves with different ENGINES, and each
// carries its own tint:
//
//   main window   WCA acrylic (SetWindowCompositionAttribute), GradientColor
//                 0x59141418 → rgba(24, 20, 20, 0.35)
//   strip         Windows.UI.Composition host-backdrop brush + THIS sprite,
//                 which was rgba(10, 10, 14, 0.62)
//
// Darker in hue and nearly double the alpha, under an identical CSS layer. That
// is the whole difference, and no amount of aligning the CSS tokens could have
// closed it — they were already aligned.
//
// So it is ONE number now: the object below, and `wcaGradientColor()` packs the
// same values into the ABGR uint32 the WCA path needs. Two representations, one
// source.
//
// WHAT THIS COSTS, because it is a real trade and not a free win: Windows'
// acrylic recipe includes a LUMINOSITY layer that normalises the backdrop's
// brightness before tinting, so 0.35 stays readable over a white page. This
// module composites a plain colour sprite over a backdrop brush and has no such
// layer — 0.62 was chosen so the strip did not wash out over a bright document.
// At 0.35 it will transmit more of whatever is behind it, which is exactly what
// makes it match the main window, and exactly what makes it thinner over white.
// `QM_GLASS_TINT=10,10,14,0.62` restores the old value in one restart.
// LIVE, not frozen. The comment above says dialling this "should cost one
// restart, not a round trip" — the Settings slider is that round trip removed.
// Read it with getGlassTint(); the export below is a getter for the same
// reason, because a destructured copy would go stale the first time the slider
// moves and the two engines would drift apart again.
let _glassTint = Object.freeze(_tintFromEnv() || { r: 24, g: 20, b: 20, a: 0.349 });
const GLASS_TINT_DEFAULT_A = _glassTint.a;
/**
 * Where a NEW Windows install's slider starts: 70, the floor (2026-11-08,
 * lib/glassTintPref.js TINT_FLOOR: below it the window washed out over a
 * white page). Before that 60 ("I want the glass tint for Windows to be 60",
 * 2026-10-18). It was 0, the bare acrylic, from 2026-10-09
 * ("make the default tint be 0 … universal"), and the acrylic's own 0.349
 * before that. macOS stays at 0 (MAC_OVERLAY_ALPHA_USER_DEFAULT). The
 * material's own value above stays as it is; this is only the preference. A
 * value someone chose is untouched (lib/glassTintPref.js).
 */
const GLASS_TINT_USER_DEFAULT_A = 0.7;

function getGlassTint() { return _glassTint; }

/**
 * Set the glass ALPHA — the one number that matters (see the note above: hue
 * was never what the eye was reacting to). Hue stays put; a colour picker is a
 * different feature. Returns the alpha actually applied.
 */
function setGlassAlpha(a) {
  const n = Number(a);
  if (!Number.isFinite(n)) return _glassTint.a;
  // 0..1 on macOS (its white frost below 0 was removed; a stored negative
  // value clamps to 0, bare glass). Windows never goes under its floor, 0.7
  // (lib/glassTintPref.js TINT_FLOOR), whatever asks: the slider, a value
  // synced from another computer, an old setting.
  const floor = IS_WIN ? require('./glassTintPref').tintFloor('glassTint') : 0;
  const clamped = Math.max(floor, Math.min(1, n));
  _glassTint = Object.freeze({ ..._glassTint, a: clamped });
  return clamped;
}

// ── macOS: the shade is CSS, not a compositor attribute ─────────────────────
//
// Everything above this line is the WINDOWS tint, and it is why the Settings
// slider was Windows-only. That was half the story. On macOS the BLUR comes
// from the NSVisualEffectView, but the SHADE sitting over it is an ordinary
// CSS colour — `--bg-base` in css/overlay/01-tokens.css and `--bg` in
// css/strip/01-tokens.css. Same knob to the eye, two unrelated mechanisms.
//
// So "macOS picks its glass by material, which has no tint level to set" was
// true about the material and wrong about the app: the alpha over it is a
// number like any other, and at 0.86 the window reads as solid — which is
// exactly the complaint the slider was built to answer.
//
// These mirror the CSS defaults; glass-tint-slider.test.js pins the two files
// together so a change to either side cannot drift silently.
const MAC_TINT_RGB = Object.freeze({ r: 18, g: 18, b: 18 });
const MAC_OVERLAY_ALPHA_DEFAULT = 0.86;
const MAC_STRIP_ALPHA_DEFAULT   = 0.52;
// The strip has a SECOND ground, and which one paints is a runtime fact the
// slider cannot see: `body.qm-glass` (main's statement that the effect really
// applied) swaps the panel between `--bg` at 0.52 and `--bg-solid` at 0.88 —
// "a 3x difference in density, the largest single term in 'the strip is darker
// than the main app'" (src/strip/ipc-handlers.js, which logs which one won).
//
// So one alpha drives BOTH, each at its own ratio, and the flag decides which
// is on screen. Driving only `--bg` is why the first cut of this moved the app
// and left the strip alone.
const MAC_STRIP_SOLID_ALPHA_DEFAULT = 0.88;

/**
 * The shade a NEW macOS install starts on — the slider's default position (0,
 * the bare glass: "make the default tint be 0", universal, 2026-10-09; it was
 * 50 before that and 60 before that).
 *
 * DELIBERATELY NOT MAC_OVERLAY_ALPHA_DEFAULT, which it used to be. That constant
 * carries two other jobs that have nothing to do with anyone's taste: it mirrors
 * the shipped `--bg-base` alpha in css/overlay/01-tokens.css (glass-tint-slider
 * .test.js pins the two files together), and it is the DENOMINATOR of the strip's
 * solid-ground ratio in macStripSolidAlpha — 0.88/0.86, "the strip's pre-glass
 * ground is ~2% denser than the overlay's". Retuning the default through it would
 * have rewritten that ratio to 0.88/0.60 and made the strip's ground half again
 * darker at every slider position, for a change that was only ever about where
 * the handle starts.
 *
 * So: material constants stay pinned to the CSS; the PREFERENCE moves on its own.
 * 0.86 read as very nearly solid, which is the complaint the slider was built to
 * answer — starting there meant most users never saw the glass at all.
 */
const MAC_OVERLAY_ALPHA_USER_DEFAULT = 0;

/**
 * The strip's shade for a given overlay shade.
 *
 * The two windows deliberately do NOT share one alpha, and 01-tokens.css
 * argues the point at length: 48% transmission is a material on a 300px
 * capsule and a wallpaper-average across a full window. "Same material,
 * different amount of it."
 *
 * Keeping the RATIO honours that while still letting one slider move both,
 * which is what was asked for. Moving them in lockstep instead would re-open
 * the teal wash the overlay value was raised to escape.
 */
/** The strip-family shade at the CURRENT slider value, as CSS. The acrylic
 *  popup windows (notification dropdown, context picker) are 300px-class
 *  surfaces like the strip, so they take the strip's ratio, not the overlay's. */
function macStripShadeCss() {
  return require('./glassShade').css(_glassTint.a, { liquid: _macLiquidGlass });
}

/**
 * The same shade, painted INSIDE the window's native glass.
 *
 * This is the end of "the shade is CSS" for windows on the composition engine:
 * a tint CALayer inside the effect view rides the same mask the blur does, so
 * it cannot desynchronise from the glass — no rung, ease, cut, morph or state
 * rule can separate them, because there is nothing to keep in step. Every bug
 * in that family (the five slider escapes, the vertical-dock cut sweep) was
 * two engines drawing one object.
 *
 * Returns true only when the native layer ACTUALLY took the colour — an old
 * prebuilt binary without setTint, a detached window, a thrown native call all
 * return false, and the caller keeps pushing the CSS shade for that window,
 * which is byte-for-byte the behaviour that binary already had.
 */
/**
 * The settled open strip's Liquid Glass sized exactly to the panel, so macOS
 * draws its rim and colour bleed at the strip's real edges (vibrancy.mm
 * FitGlass). macOS + Liquid Glass only; a no-op elsewhere. Returns true when
 * the glass is now fitted.
 */
function setGlassFit(win, fit) {
  if (!IS_MAC || !_macLiquidGlass || !bd || typeof bd.setGlassFit !== 'function') return false;
  if (!win || win.isDestroyed?.()) return false;
  try {
    const res = bd.setGlassFit(win, !!fit);
    return !!(res && res.ok && res.fitted);
  } catch { return false; }
}

/**
 * The strip's white hairline, drawn by the glass itself (native/qm-backdrop
 * `setEdge`): bound to the Windows clip, riding the macOS mask's animations, so
 * it cannot trail the glass mid-morph the way the page's CSS line did.
 * `{ opacity, ms?, delayMs?, from? }`. Returns true only when the native layer
 * took it; false (an older binary, a detached window, the engine off) means
 * "keep the CSS line", which is exactly what that window already shows.
 */
function setEdge(win, spec) {
  if (!bd || typeof bd.setEdge !== 'function') return false;
  if (!win || win.isDestroyed?.()) return false;
  const res = _call('setEdge', win, spec);
  return !!(res && res.ok);
}

function applyNativeTint(win) {
  if (!IS_MAC) return false;
  if (!win || win.isDestroyed?.()) return false;
  try {
    const { r, g, b } = MAC_TINT_RGB;
    if (!bd || typeof bd.setTint !== 'function') return false;
    // The slider's shade (lib/glassShade.js), on the same
    // curve as the main window (Liquid Glass or not), so the two still match:
    // a flat colour over the glass composites the same whether CSS draws it
    // or a layer does. NATIVE ON LIQUID GLASS TOO: the CSS shade there was cut
    // by a clip-path that only tracks the native mask, and mid-morph the gap
    // showed as a light fringe (vibrancy.mm EnsureTintLayer).
    const sh = require('./glassShade').shade(_glassTint.a, { liquid: _macLiquidGlass })
      || { r, g, b, a: macStripAlpha(_glassTint.a) };
    const res = bd.setTint(win, { r: sh.r, g: sh.g, b: sh.b, a: sh.a });
    return !!(res && res.ok && res.applied !== false);
  } catch {
    return false;
  }
}

// LIQUID GLASS: ONE SHADE ON EVERY SURFACE. The main window's shade over
// Liquid Glass is the slider alpha scaled down, in CSS
// (css/overlay/01-tokens.css, `[data-platform=darwin].qm-liquid-glass`:
// `calc(var(--bg-alpha) * 0.55)`), with no tint in the glass itself. The strip,
// the silent pill and the expanded pill used to get the full slider alpha PLUS
// a tint inside the glass: visibly darker than the app. They now get exactly
// the app's recipe: the same scaled CSS shade, painted the same way (CSS over
// the glass, not a native colour layer), and no glass tint. liquid-glass.test.js
// keeps this number equal to the CSS one.
// (The shade itself is lib/glassShade.js now: the old plain 0.55 scale is its
// slope up to the default position, then it climbs to near-solid.)
// Set once at boot from the stored switch (setMacLiquidGlass, below).
let _macLiquidGlass = false;

function macStripAlpha(overlayAlpha) {
  // IDENTITY NOW — the ratio is gone, by request. The 0.52/0.86 scaling argued
  // that one transmission reads differently on a 300px capsule than across a
  // full window; the field verdict was the opposite: "the mini strip tint
  // doesn't match the main app... I've maximized it, the main app goes
  // completely solid, but the mini strip doesn't. They both need to match."
  // One slider, one alpha, both surfaces — at 100 both go solid, at any stop
  // they are the same shade. MAC_STRIP_ALPHA_DEFAULT survives only as the
  // no-value fallback below and in the --bg default token.
  const n = Number(overlayAlpha);
  if (!Number.isFinite(n)) return MAC_STRIP_ALPHA_DEFAULT;
  // The shade's alpha; the colour itself comes from
  // lib/glassShade.js, which every shade below goes through.
  return require('./glassShade').shade(Math.min(1, n), { liquid: _macLiquidGlass }).darkA;
}

/** The strip's PRE-GLASS ground, same alpha, its own ratio. See the note above. */
function macStripSolidAlpha(overlayAlpha) {
  const n = Number(overlayAlpha);
  if (!Number.isFinite(n)) return MAC_STRIP_SOLID_ALPHA_DEFAULT;
  return Math.max(0, Math.min(1, n * (MAC_STRIP_SOLID_ALPHA_DEFAULT / MAC_OVERLAY_ALPHA_DEFAULT)));
}

/**
 * Every ground the macOS strip might be painting, for one slider alpha.
 *
 * Three, not one, because the panel's ground depends on `body.qm-glass` — a
 * runtime flag main owns — and the collapsed pill's depends on it too. Sending
 * all three means the strip repaints correctly whichever path it is on, with
 * no round trip to ask which that is.
 */
function macStripVars(overlayAlpha) {
  const shadeCss = require('./glassShade').css(overlayAlpha, { liquid: _macLiquidGlass })
    || macTintCss(macStripAlpha(overlayAlpha));
  return {
    '--bg':              shadeCss,
    // The no-glass ground keeps its own heavier ratio: it is a fallback that
    // has to read over a bare desktop.
    '--bg-solid':        macTintCss(macStripSolidAlpha(Math.max(0, Number(overlayAlpha) || 0))),
    // The glass path paints nothing on the panel; the shade rides the shared
    // surface node instead (css/surface-morph.css, "THE ONE PLACE A SHADE MAY
    // LAND ON GLASS") so the pill and the panel stay one object.
    '--qm-glass-shade':  shadeCss,
    // The calm layer under the answer text (Liquid Glass only), the strip's
    // half of the main window's reading plate; 'transparent' otherwise.
    '--qm-read-plate':   require('./glassShade').readPlateCss(overlayAlpha, { liquid: _macLiquidGlass }),
  };
}

/** `rgba(...)` for a shade alpha — the exact form the CSS custom property holds. */
function macTintCss(alpha) {
  const n = Number(alpha);
  const a = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : MAC_OVERLAY_ALPHA_DEFAULT;
  const { r, g, b } = MAC_TINT_RGB;
  return `rgba(${r},${g},${b},${Math.round(a * 1000) / 1000})`;
}

/**
 * The same tint as the ABGR uint32 `ACCENT_POLICY.GradientColor` wants
 * (0xAABBGGRR — red in the LOW byte, which is the part that is easy to get
 * backwards and produces a plausible-looking wrong colour).
 *
 * Exported so windowManager's WCA path and the composition path cannot drift:
 * they are the same surface on two engines and must read as one material.
 */
function wcaGradientColor(tint) {
  const t = tint || _glassTint;
  const b255 = (v) => Math.max(0, Math.min(255, Math.round(v))) >>> 0;
  // NEVER 0. WCA acrylic (AccentState 4, every caller of this) does not draw
  // the blur under a fully transparent GradientColor: the window paints SOLID
  // BLACK. The Glass tint slider at 0 (the default since 2026-10-09) turned
  // the Windows main window black while the strip, on the composition engine
  // (whose sprite takes 0 fine), showed the glass. 1/255 is no tint to the eye.
  const a255 = Math.max(1, b255((t.a == null ? 1 : t.a) * 255));
  return ((a255 << 24) | (b255(t.b) << 16) | (b255(t.g) << 8) | b255(t.r)) >>> 0;
}

// The macOS material behind 'acrylic'. Every call site says 'acrylic', and the
// native side maps any unrecognised name to NSVisualEffectMaterialHUDWindow —
// the DARKEST material macOS has. The field report ("the pill is a black box;
// I want the acrylic") with a paint probe showing the DOM at rgba(0,0,0,0)
// proved the black was this material, not CSS. 'popover' is the frosted
// material real macOS chrome uses (menus, popovers) — genuinely translucent in
// both appearances. Overridable for taste without a rebuild:
//   QM_MAC_MATERIAL = popover | menu | sidebar | underWindowBackground |
//                     fullScreenUI | hud
const MAC_MATERIAL = String(process.env.QM_MAC_MATERIAL || 'popover').trim();

// LIQUID GLASS ON THE STRIP (macOS 26 trial, step 1). With the Settings switch
// on, 'acrylic' means Apple's NSGlassEffectView instead of the effect view:
// vibrancy.mm hosts it in the same container under the same animated mask, so
// the pill, the sliver and the Mercury morph keep their shapes. Set once at
// boot by windowManager from the stored switch (a change restarts the app).
function setMacLiquidGlass(on) { _macLiquidGlass = !!on; }

// The glass's own dark tint. Liquid Glass is much lighter than the popover
// material it replaces, so the CSS shade alone (the Glass tint slider) leaves
// the strip a milky grey next to a dark app. This darkens the glass itself,
// in the app's tint colour; the slider's shade still sits on top.
// QM_LIQUID_TINT=0..1 overrides the strength for tuning without a rebuild.
// ONE LOOK WHATEVER HAS FOCUS. Liquid Glass hides its lens layer (refraction,
// highlights) in a window that is not key, so the app and the strip swapped
// looks with every click. vibrancy.mm's pinGlassLook holds that layer at one
// opacity across focus changes, for every glass view in the window. Active
// (1) by default; QM_LIQUID_LOOK=inactive holds the flat look (0) instead.
const MAC_LIQUID_LOOK_OPACITY = String(process.env.QM_LIQUID_LOOK || '').trim() === 'inactive' ? 0 : 1;
// NEVER GREY (experiment). The pin above restores the focused recipe after
// macOS has switched away from it, so the grey can still show for a frame.
// With this on, the glass windows also tell AppKit they always LOOK focused
// (appearance only: real focus and typing are untouched), so the switch never
// starts. On by default with the focused look; QM_LIQUID_ACTIVE=0 turns it off
// to compare.
const MAC_LIQUID_ALWAYS_ACTIVE = MAC_LIQUID_LOOK_OPACITY === 1 && String(process.env.QM_LIQUID_ACTIVE || '').trim() !== '0';

/** Diagnostic, any window: the look pin's counters and live backdrop inputs. */
function glassLookStats(win) {
  if (!IS_MAC || !bd || typeof bd.glassLookStats !== 'function') return { ok: false, reason: 'unsupported' };
  return _call('glassLookStats', win);
}

function pinGlassLook(win, opacity = MAC_LIQUID_LOOK_OPACITY) {
  if (!IS_MAC || !bd || typeof bd.pinGlassLook !== 'function') return { ok: false, reason: 'unsupported' };
  return _call('pinGlassLook', win, opacity, opacity === 1 && MAC_LIQUID_ALWAYS_ACTIVE);
}

const MAC_LIQUID_TINT_ALPHA = (() => {
  const n = Number(process.env.QM_LIQUID_TINT);
  // 0 by default: the main window's glass has no tint of its own, and the
  // strip family must match it (see lib/glassShade.js).
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0;
})();

function setMaterial(win, material) {
  const o = typeof material === 'string' ? { material } : Object.assign({}, material || {});
  if (IS_WIN && o.material !== 'none' && o.tint === undefined) o.tint = _glassTint;
  if (IS_MAC && o.material === 'acrylic') o.material = _macLiquidGlass ? 'liquidGlass' : MAC_MATERIAL;
  if (IS_MAC && o.material === 'liquidGlass' && o.glassTint === undefined) {
    o.glassTint = { ...MAC_TINT_RGB, a: MAC_LIQUID_TINT_ALPHA };
  }
  const res = _call('setMaterial', win, o);
  if (IS_MAC && o.material === 'liquidGlass' && res && res.ok) pinGlassLook(win);
  return res;
}

/** Instant shape. `{ x, y, w, h, radius }` in DIPs, window-relative — build it
 *  with `lib/surfaceGeometry.js`, which is where that maths is unit-tested. */
function setShape(win, shape) { return _call('setShape', win, shape); }

/** Compositor-side morph; returns immediately. Omit `from` so an interrupted
 *  morph continues from where it actually is instead of snapping back. */
function animateShape(win, spec) { return _call('animateShape', win, spec); }

function detach(win) {
  const id = _winId(win);
  if (id != null) _nativeShape.delete(id);
  if (!bd || !SUPPORTED_PLATFORM) return { ok: true, noop: true };
  try { return bd.detach(win) || { ok: true }; } catch { return { ok: true, noop: true }; }
}

function detachAll() {
  _nativeShape.clear();
  if (!bd || !SUPPORTED_PLATFORM) return { ok: true, detached: 0, noop: true };
  try { return bd.detachAll() || { ok: true }; } catch { return { ok: true, noop: true }; }
}

function metrics(win) { return _call('metrics', win); }
/** Live mask shape for morph diagnostics — see native/index.js `probe`. */
function probe(win) { return _call('probe', win); }
/** Liquid Glass trial: the glass view's focus-related state, for diffing focus vs blur. */
function glassProbe(win) { return bd && typeof bd.glassProbe === 'function' ? _call('glassProbe', win) : { ok: false, reason: 'unsupported' }; }

/**
 * Hand frontmost status back to the previously-active app ([NSApp deactivate]),
 * hiding/moving nothing. Lets an always-on-top overlay leave the key-window
 * state (which blanks a transparent window's web content) with no flicker and no
 * summon of the app's other windows. macOS only; a non-mac platform or a pre-
 * export binary returns {ok:false} and the caller keeps its hide/show fallback.
 */
function deactivateApp() {
  if (!bd || !SUPPORTED_PLATFORM || typeof bd.deactivateApp !== 'function') {
    return { ok: false, reason: 'unsupported' };
  }
  try { return bd.deactivateApp() || { ok: true }; }
  catch (e) { return { ok: false, reason: 'threw', detail: String(e) }; }
}


/**
 * One-shot capability report. Log this ONCE at startup: it is what turns "the
 * backdrop silently did nothing" into a one-line explanation, and it is the
 * reason the load failure above is recorded rather than printed.
 */
// ── engine capabilities ─────────────────────────────────────────────────────
//
// What the LIVE engine can and cannot do, so callers ask the engine instead of
// branching on process.platform. The two implementations behind this contract
// differ in four ways that matter to a caller, and each is a named flag rather
// than folklore:
//
//   perCornerRadius       win32 has four independent corner radii; CALayer has one
//   animatesCornerRadius  CA animates it; CompositionRectangleClip refused to
//   logicalGeometry       darwin needs no DPI multiply; win32 does
//   requiresFrameAtZero   CA rejects keyTimes[0] != 0, so the Windows
//                         resume-by-omitting-frame-0 trick is unavailable
//
// Cached: it cannot change within a process, and the read crosses N-API.
let _capsCache = null;
function capabilities() {
  if (_capsCache) return _capsCache;
  let caps = {};
  try {
    const d = diagnostics();
    if (d && d.native && d.native.capabilities) caps = d.native.capabilities;
  } catch { caps = {}; }
  // An unavailable engine reports nothing, and every flag then reads falsey —
  // which is the safe direction: callers fall back to the conservative path.
  //
  // But DON'T cache that nothing. `{}` is truthy, so the old `if (_capsCache)`
  // treated "the addon wasn't loaded when someone first asked" as the final
  // answer and pinned every capability false for the process. The addon now
  // retries a failed first load, and this would have thrown that away — the
  // window would heal and the capability table would still say it hadn't.
  if (Object.keys(caps).length === 0) return caps;
  _capsCache = caps;
  return caps;
}

function diagnostics() {
  const d = {
    platform: process.platform,
    arch: process.arch,
    moduleLoaded: !!bd,
    loadError,
    optOut: _optOut,                // QM_BACKDROP=0 — old WCA path forced
    forceOn: _forceOn,              // QM_BACKDROP=1 — overrides the crash breaker
    packaged: _isPackaged(),        // breaker only arms in packaged builds
    disabled: isDisabled(),
    forcedOff: _forcedOff,
    forcedReason: _forcedReason,
    engineAvailable: _engineAvailable(),
    nativeShapeWindows: _nativeShape.size,
  };
  if (bd && typeof bd.diagnostics === 'function') {
    try { d.native = bd.diagnostics(); } catch (e) { d.nativeError = e && e.message; }
  }
  return d;
}

module.exports = {
  isNativeShape,
  nativeShapeWindowIds,
  attach,
  setMaterial,
  setMacLiquidGlass,
  glassProbe,
  pinGlassLook,
  glassLookStats,
  get GLASS_TINT() { return _glassTint; },
  GLASS_TINT_DEFAULT_A,
  GLASS_TINT_USER_DEFAULT_A,
  getGlassTint,
  setGlassAlpha,
  wcaGradientColor,
  MAC_TINT_RGB,
  MAC_OVERLAY_ALPHA_DEFAULT,
  MAC_OVERLAY_ALPHA_USER_DEFAULT,
  MAC_STRIP_ALPHA_DEFAULT,
  MAC_STRIP_SOLID_ALPHA_DEFAULT,
  macStripAlpha,
  macStripShadeCss,
  applyNativeTint,
  setGlassFit,
  setEdge,
  macStripSolidAlpha,
  macStripVars,
  isMacLiquidGlass: () => _macLiquidGlass,
  macTintCss,
  setShape,
  animateShape,
  deactivateApp,
  detach,
  detachAll,
  metrics,
  probe,
  isDisabled,
  setDisabled,
  forceDisable,
  forcedReason,
  noteLaunchOutcome,
  capabilities,
  diagnostics,
  CRASH_BREAKER_THRESHOLD,
};
