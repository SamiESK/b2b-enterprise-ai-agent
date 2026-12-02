'use strict';

const path = require('path');

const LIQUID_GLASS_RADIUS = 16;

function macMajor() {
  try {
    const v = typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : '';
    return parseInt(String(v).split('.')[0], 10) || 0;
  } catch { return 0; }
}

function isSupported() {
  return process.platform === 'darwin' && macMajor() >= 26;
}

function addonPath() {
  const entry = require.resolve('electron-liquid-glass');
  const pkg = path.join(path.dirname(entry), '..');
  const file = process.arch === 'arm64'
    ? path.join('darwin-arm64', 'node.napi.armv8.node')
    : path.join('darwin-x64', 'node.napi.node');
  return path.join(pkg, 'prebuilds', file).replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}

let _addon;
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

function preference(store) {
  let v;
  try { v = store.get('liquidGlass'); } catch { return 'off'; }
  return v === true ? 'on' : v === false ? 'off' : 'auto';
}

function reduceTransparency() {
  try { return !!require('electron').nativeTheme.prefersReducedTransparency; } catch { return false; }
}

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

function shouldUse(store) { return decide(store).use; }

function blockAuto(store, reason) {
  try {
    if (preference(store) !== 'auto') return false;
    store.set('liquidGlassAutoBlocked', String(reason || 'blocked'));
    console.warn(`[liquid-glass] automatic turned off on this Mac: ${reason}`);
    return true;
  } catch { return false; }
}

const CRASH_BREAKER_THRESHOLD = 2;
function noteLaunchOutcome(store, outcome, { packaged } = {}) {
  const streak = outcome && Number.isFinite(outcome.dirtyStreak) ? outcome.dirtyStreak : 0;
  let wasOn = false;
  try { wasOn = store.get('liquidGlassInUse') === true; } catch {}
  if (streak < CRASH_BREAKER_THRESHOLD || !wasOn) return { tripped: false, streak };
  const isPackaged = typeof packaged === 'boolean' ? packaged : (() => { try { return !!require('electron').app.isPackaged; } catch { return false; } })();
  if (!isPackaged) return { tripped: false, streak, devSkipped: true };
  return { tripped: blockAuto(store, `${streak} unclean shutdowns in a row with it on`), streak };
}

function apply(win, { radius = LIQUID_GLASS_RADIUS } = {}) {
  const addon = load();
  if (!addon || !win || win.isDestroyed()) return -1;
  try {
    const id = addon.addView(win.getNativeWindowHandle(), { cornerRadius: radius });
    if (id >= 0) { try { require('./backdrop').pinGlassLook(win); } catch {} }
    try { win.invalidateShadow(); } catch {}
    return id;
  } catch (e) {
    console.warn('[liquid-glass] addView failed:', e && e.message);
    return -1;
  }
}

function onboardingCardCss(t, { radius = LIQUID_GLASS_RADIUS, liquid = true } = {}) {
  const glassShade = require('./glassShade');
  const fill = glassShade.css(t, { liquid })
    || glassShade.css(require('./backdrop').MAC_OVERLAY_ALPHA_USER_DEFAULT, { liquid });
  return liquid
    ? `.is-mac .ob-window { background: ${fill} !important; border-radius: ${radius}px !important; }`
    : `.is-mac .ob-window { background: ${fill} !important; }`;
}


function popupsUseGlass({ platform = process.platform, mainOnGlass } = {}) {
  if (platform !== 'darwin') return false;
  let on = mainOnGlass;
  if (on === undefined) { try { on = !!require('./appState').mainWindowLiquidGlass; } catch { on = false; } }
  return !!on && !!load();
}

function popupMaterialOptions(opts) {
  if ((opts && opts.platform ? opts.platform : process.platform) !== 'darwin') return {};
  return popupsUseGlass(opts) ? {} : { vibrancy: 'hud', visualEffectState: 'active' };
}

function applyToPopup(win, { radius = LIQUID_GLASS_RADIUS, ...opts } = {}) {
  if (!win || win.isDestroyed() || !popupsUseGlass(opts)) return false;
  if (apply(win, { radius }) >= 0) { win._qmLiquidGlass = true; return true; }
  try { win.setVibrancy('hud'); } catch { }
  console.warn('[liquid-glass] popup: failed to attach — using the standard material');
  return false;
}

function popupCss(root, { radius = LIQUID_GLASS_RADIUS } = {}) {
  const plate = 'var(--qm-read-plate, transparent)';
  return `${root} { background: linear-gradient(${plate}, ${plate}), var(--qm-glass-shade, transparent) !important; border-radius: ${radius}px !important; }`;
}

function popupVars(t) {
  const glassShade = require('./glassShade');
  return {
    '--qm-glass-shade': glassShade.css(t, { liquid: true }) || 'transparent',
    '--qm-read-plate': glassShade.readPlateCss(t, { liquid: true }),
  };
}

function _setAddonForTest(addon) { _addon = addon; }

module.exports = {
  LIQUID_GLASS_RADIUS, isSupported, load, shouldUse, decide, preference, blockAuto,
  noteLaunchOutcome, apply, macMajor, onboardingCardCss,
  popupsUseGlass, popupMaterialOptions, applyToPopup, popupCss, popupVars, _setAddonForTest,
};
