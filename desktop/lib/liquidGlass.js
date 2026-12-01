'use strict';
// ── LIQUID GLASS ON THE MAIN WINDOW (macOS 26) — ON BY DEFAULT WHERE IT WORKS ─
// macOS 26 has a new material, Liquid Glass (NSGlassEffectView). Electron has
// no option for it (43's `vibrancy` only knows the older NSVisualEffectView
// materials), so the third-party `electron-liquid-glass` package supplies the
// native view: it inserts an NSGlassEffectView behind the web contents.
//
// Why this module, and not the package's own JS wrapper:
//   · its loader calls require('node-gyp-build'), which the package does not
//     list as a dependency, so it loads only when something else happened to
//     install it;
//   · it runs `sw_vers` through execSync at load.
// So this loads the package's prebuilt binary directly and asks Electron for
// the macOS version instead.
//
// What it can do: one glass view the size of the whole window, with a corner
// radius. Nothing else: it cannot shape the glass to part of a window or
// animate it, which is why it dresses whole windows (the main window, the
// sign-in window, the popup windows below) and not the strip.
//
// Machine-level, not a synced user setting: whether it works depends on this
// Mac's macOS, so `liquidGlass` stays out of USER_SETTINGS_DEFAULTS.
//
// THREE STATES, so no user ever needs a terminal to get it:
//   unset  AUTOMATIC: on when this Mac runs macOS 26+ and the module loads,
//          unless a safety net below has turned automatic off on this Mac;
//   true   the user switched it on in Settings: on wherever it can work;
//   false  the user switched it off: always respected.
//
// SAFETY NETS (automatic mode only; an explicit choice is the user's):
//   · "Reduce transparency" (macOS Accessibility) keeps it off: that user asked
//     for solid windows;
//   · the glass failing to attach at launch falls back to the old material in
//     that same launch (windowManager) and turns automatic off on this Mac;
//   · two consecutive unclean shutdowns WITH it on turn automatic off too: the
//     always-focused look rests on private macOS calls (vibrancy.mm), which a
//     future macOS could break. Packaged builds only: in development Ctrl+C is
//     indistinguishable from a crash.
// The reason is stored in `liquidGlassAutoBlocked` and logged at boot.

const path = require('path');

// Matches `html.qm-liquid-glass .app { border-radius }` in
// css/overlay/02-layout.css, so the glass and the app's own edge coincide.
const LIQUID_GLASS_RADIUS = 16;

function macMajor() {
  try {
    const v = typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : '';
    return parseInt(String(v).split('.')[0], 10) || 0;
  } catch { return 0; }
}

/** macOS 26 or later: the only place NSGlassEffectView exists. */
function isSupported() {
  return process.platform === 'darwin' && macMajor() >= 26;
}

function addonPath() {
  // `exports` exposes only '.', so resolve the entry and walk up to the package.
  const entry = require.resolve('electron-liquid-glass');
  const pkg = path.join(path.dirname(entry), '..');
  const file = process.arch === 'arm64'
    ? path.join('darwin-arm64', 'node.napi.armv8.node')
    : path.join('darwin-x64', 'node.napi.node');
  // A native module cannot be loaded from inside app.asar; package.json's
  // asarUnpack puts the prebuilds beside it.
  return path.join(pkg, 'prebuilds', file).replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}

let _addon;   // undefined = not tried yet, null = unavailable
function load() {
  if (_addon !== undefined) return _addon;
  _addon = null;
  if (!isSupported()) return null;
  try {
    const mod = require(addonPath());
    _addon = new mod.LiquidGlassNative();
  } catch (e) {
    console.warn('[liquid-glass] native module unavailable:', e && e.message);
  }
  return _addon;
}

/** 'auto' | 'on' | 'off' — see THREE STATES above. */
function preference(store) {
  let v;
  try { v = store.get('liquidGlass'); } catch { return 'off'; }
  return v === true ? 'on' : v === false ? 'off' : 'auto';
}

/** macOS "Reduce transparency". Electron exposes it on nativeTheme. */
function reduceTransparency() {
  try { return !!require('electron').nativeTheme.prefersReducedTransparency; } catch { return false; }
}

/**
 * Why Liquid Glass is or is not used on this launch: { use, mode, reason }.
 * Logged at boot, so "why is it off on this Mac?" has an answer in the log.
 */
function decide(store, { reducedTransparency = reduceTransparency() } = {}) {
  const mode = preference(store);
  if (mode === 'off') return { use: false, mode, reason: 'switched off in Settings' };
  if (!isSupported()) return { use: false, mode, reason: `needs macOS 26 (this is ${macMajor() || 'not macOS'})` };
  if (mode === 'auto') {
    let blocked = null;
    try { blocked = store.get('liquidGlassAutoBlocked') || null; } catch {}
    if (blocked) return { use: false, mode, reason: `automatic is off on this Mac: ${blocked}` };
    if (reducedTransparency) return { use: false, mode, reason: 'Reduce transparency is on' };
  }
  if (!load()) return { use: false, mode, reason: 'the native module did not load' };
  return { use: true, mode, reason: mode === 'on' ? 'switched on in Settings' : 'automatic' };
}

/**
 * Should the main window use Liquid Glass? decide() says yes. That includes
 * the native module having actually loaded, which is not optional: the window
 * is created transparent for it, and a transparent window with no glass behind
 * it is an invisible window.
 */
function shouldUse(store) { return decide(store).use; }

/** Automatic mode stops on this Mac (an explicit Settings choice is untouched). */
function blockAuto(store, reason) {
  try {
    if (preference(store) !== 'auto') return false;
    store.set('liquidGlassAutoBlocked', String(reason || 'blocked'));
    console.warn(`[liquid-glass] automatic turned off on this Mac: ${reason}`);
    return true;
  } catch { return false; }
}

const CRASH_BREAKER_THRESHOLD = 2;
/**
 * The crash breaker, fed the boot-time session outcome (lib/crashLog.js
 * checkAndArmSessionStamp). Trips only when the dirty sessions ran WITH Liquid
 * Glass (`liquidGlassInUse`, recorded at window creation), only in automatic
 * mode, and only in a packaged build.
 */
function noteLaunchOutcome(store, outcome, { packaged } = {}) {
  const streak = outcome && Number.isFinite(outcome.dirtyStreak) ? outcome.dirtyStreak : 0;
  let wasOn = false;
  try { wasOn = store.get('liquidGlassInUse') === true; } catch {}
  if (streak < CRASH_BREAKER_THRESHOLD || !wasOn) return { tripped: false, streak };
  const isPackaged = typeof packaged === 'boolean' ? packaged : (() => { try { return !!require('electron').app.isPackaged; } catch { return false; } })();
  if (!isPackaged) return { tripped: false, streak, devSkipped: true };
  return { tripped: blockAuto(store, `${streak} unclean shutdowns in a row with it on`), streak };
}

/**
 * Put the glass behind `win`'s web contents, or replace it (the native side
 * removes the previous view first). Returns the view id, or -1.
 */
function apply(win, { radius = LIQUID_GLASS_RADIUS } = {}) {
  const addon = load();
  if (!addon || !win || win.isDestroyed()) return -1;
  try {
    const id = addon.addView(win.getNativeWindowHandle(), { cornerRadius: radius });
    // Hold the glass's lens layer on across focus changes, as on the strip:
    // Liquid Glass flattens in a window that is not key (see backdrop.js
    // pinGlassLook). qm-backdrop does it for any window, not only its own.
    if (id >= 0) { try { require('./backdrop').pinGlassLook(win); } catch {} }
    // A transparent window's shadow is traced from what is painted; retrace it
    // around the new glass so the window does not float shadowless.
    try { win.invalidateShadow(); } catch {}
    return id;
  } catch (e) {
    console.warn('[liquid-glass] addView failed:', e && e.message);
    return -1;
  }
}

/**
 * The onboarding / sign-in card (macOS). That window's card paints its own
 * fill (onboarding.css --ob-card, a near-solid 0.62), which would bury the
 * glass. It wears the SAME shade as the main app at the user's slider position
 * instead (lib/glassShade.js), so the first window a new user sees is the same
 * material as the app it opens into: over Liquid Glass on the liquid curve,
 * with the glass's corners; over the vibrancy on the plain one, keeping the
 * window's own corner. At the default, 0, that is the bare glass either way.
 * Pure, for the test.
 * @param {number} t  the Glass tint slider position (glassTintMac)
 */
function onboardingCardCss(t, { radius = LIQUID_GLASS_RADIUS, liquid = true } = {}) {
  const glassShade = require('./glassShade');
  const fill = glassShade.css(t, { liquid })
    || glassShade.css(require('./backdrop').MAC_OVERLAY_ALPHA_USER_DEFAULT, { liquid });
  return liquid
    ? `.is-mac .ob-window { background: ${fill} !important; border-radius: ${radius}px !important; }`
    : `.is-mac .ob-window { background: ${fill} !important; }`;
}

// ── THE POPUP WINDOWS ────────────────────────────────────────────────────────
// The bell's list, the Notes Transforms menu, the context picker and the
// Memory dock and detail are windows of their own (ipc/popoverWindow.js says
// why), so they can wear the real material instead of a CSS imitation. They
// FOLLOW THE MAIN WINDOW: Liquid Glass when it is on it (the same decision,
// already made and attached), the vibrancy otherwise, so the app and what it
// opens are one material. The glass needs what the main window needs: created
// transparent and WITHOUT vibrancy (with both, the vibrancy wins), the glass
// attached before the page loads, and the vibrancy put back if it will not
// attach, since a transparent window with nothing behind it is invisible.

/** Is the main window on Liquid Glass? The popups follow it. */
function popupsUseGlass({ platform = process.platform, mainOnGlass } = {}) {
  if (platform !== 'darwin') return false;
  let on = mainOnGlass;
  if (on === undefined) { try { on = !!require('./appState').mainWindowLiquidGlass; } catch { on = false; } }
  return !!on && !!load();
}

/** The macOS material options for a popup's BrowserWindow: none for the glass. */
function popupMaterialOptions(opts) {
  if ((opts && opts.platform ? opts.platform : process.platform) !== 'darwin') return {};
  return popupsUseGlass(opts) ? {} : { vibrancy: 'hud', visualEffectState: 'active' };
}

/**
 * Attach the glass to a popup made with popupMaterialOptions(), at the popup's
 * own corner radius. Returns true when the popup is on the glass, and marks the
 * window so the tint loop (windowManager._applyMacGlassTint) paints its shade
 * in CSS rather than inside a vibrancy it does not have.
 */
function applyToPopup(win, { radius = LIQUID_GLASS_RADIUS, ...opts } = {}) {
  if (!win || win.isDestroyed() || !popupsUseGlass(opts)) return false;
  if (apply(win, { radius }) >= 0) { win._qmLiquidGlass = true; return true; }
  try { win.setVibrancy('hud'); } catch { /* window mid-teardown */ }
  console.warn('[liquid-glass] popup: failed to attach — using the standard material');
  return false;
}

/**
 * A popup page's ground over the glass. On the vibrancy those pages paint
 * nothing on macOS (the material is the surface), and bare Liquid Glass is a
 * milky grey beside the dark app. So the root takes the main window's own
 * ground, shade plus reading plate, from the variables the tint loop pushes as
 * the slider moves, and the glass's corner. Pure, for the test.
 */
function popupCss(root, { radius = LIQUID_GLASS_RADIUS } = {}) {
  const plate = 'var(--qm-read-plate, transparent)';
  return `${root} { background: linear-gradient(${plate}, ${plate}), var(--qm-glass-shade, transparent) !important; border-radius: ${radius}px !important; }`;
}

/** The variables that ground: the shade and the plate at the slider's `t`. */
function popupVars(t) {
  const glassShade = require('./glassShade');
  return {
    '--qm-glass-shade': glassShade.css(t, { liquid: true }) || 'transparent',
    '--qm-read-plate': glassShade.readPlateCss(t, { liquid: true }),
  };
}

// Tests only: stand in for the native addon (CI runs on Linux, where the
// darwin-only package is not even installed).
function _setAddonForTest(addon) { _addon = addon; }

module.exports = {
  LIQUID_GLASS_RADIUS, isSupported, load, shouldUse, decide, preference, blockAuto,
  noteLaunchOutcome, apply, macMajor, onboardingCardCss,
  popupsUseGlass, popupMaterialOptions, applyToPopup, popupCss, popupVars, _setAddonForTest,
};
