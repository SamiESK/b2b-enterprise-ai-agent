'use strict';


let bd = null;
let loadError = null;
try {
  bd = require('../native/qm-backdrop');
} catch (e) {
  bd = null;
  loadError = e && e.message ? e.message : String(e);
}

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const SUPPORTED_PLATFORM = IS_WIN || IS_MAC;

let _disabled = process.env.QM_NO_NATIVE_GLASS === '1';

const _optOut = process.env.QM_BACKDROP === '0';
const _forceOn = process.env.QM_BACKDROP === '1';

function _isPackaged() {
  try { return !!require('electron').app.isPackaged; } catch { return false; }
}

let _forcedOff = false;
let _forcedReason = null;

function _wmGlassDisabled() {
  try {
    const id = require.resolve('./windowManager');
    const mod = require.cache[id];
    const wm = mod && mod.exports;
    if (wm && typeof wm.isGlassDisabled === 'function') return !!wm.isGlassDisabled();
  } catch { }
  return null;
}

function isDisabled() {
  if (_forcedOff || _disabled) return true;
  return _wmGlassDisabled() === true;
}

function setDisabled(v) {
  _disabled = !!v;
  if (_disabled) {
    console.log('[backdrop] native glass DISABLED (safe mode)');
    detachAll();
  }
  try { if (bd && typeof bd.setDisabled === 'function') bd.setDisabled(isDisabled()); } catch { }
}

function forceDisable(reason) {
  if (_forcedOff) return { ok: true, alreadyForced: true, reason: _forcedReason };
  _forcedOff = true;
  _forcedReason = reason || 'unspecified';
  const line = `[backdrop] FORCE-DISABLED: ${_forcedReason}`;
  try { require('./crashLog').syncLog(line); } catch { }
  try { console.warn(line); } catch { }
  detachAll();
  try { if (bd && typeof bd.setDisabled === 'function') bd.setDisabled(true); } catch { }
  return { ok: true, forced: true, reason: _forcedReason };
}

function forcedReason() { return _forcedOff ? _forcedReason : null; }

const CRASH_BREAKER_THRESHOLD = 2;

function noteLaunchOutcome(outcome, opts) {
  const o = outcome && typeof outcome === 'object' ? outcome : {};
  const packaged = (opts && typeof opts.packaged === 'boolean') ? opts.packaged : _isPackaged();
  const known = Number.isFinite(o.dirtyStreak);
  const streak = known
    ? Math.max(0, Math.floor(o.dirtyStreak))
    : (o.prevClean === false ? 1 : 0);

  if (streak >= CRASH_BREAKER_THRESHOLD) {
    if (_forceOn) {
      try { console.warn(`[backdrop] crash breaker would have tripped (${streak} unclean shutdowns) — overridden by QM_BACKDROP=1`); } catch { }
      return { streak, tripped: false, known, overridden: true };
    }
    if (!packaged) {
      try { console.warn(`[backdrop] crash breaker NOT armed in a dev build (${streak} unclean shutdowns — Ctrl+C is indistinguishable from a crash here). Use QM_BACKDROP=0 to force the old WCA path.`); } catch { }
      return { streak, tripped: false, known, devSkipped: true };
    }
    forceDisable(`${streak} consecutive unclean shutdowns (threshold ${CRASH_BREAKER_THRESHOLD})`);
    return { streak, tripped: true, known };
  }
  if (streak > 0 && !known) {
    try {
      require('./crashLog').syncLog(
        '[backdrop] previous session ended uncleanly; breaker needs ' +
        `${CRASH_BREAKER_THRESHOLD} consecutive (crashLog does not track a streak — see noteLaunchOutcome)`,
      );
    } catch { }
  }
  return { streak, tripped: false, known };
}

const _nativeShape = new Map();

function _winId(win) {
  try {
    if (!win) return null;
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return null;
    return typeof win.id === 'number' ? win.id : null;
  } catch {
    return null;
  }
}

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

function isNativeShape(win) {
  const id = _winId(win);
  if (id == null) return false;
  return _nativeShape.get(id) === true;
}

function nativeShapeWindowIds() {
  return Array.from(_nativeShape.keys());
}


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
    return { ok: false, reason: 'native-threw', detail: e && e.message ? e.message : String(e) };
  }
}

function attach(win, opts) {
  const id = _winId(win);
  if (id != null) _nativeShape.delete(id);
  if (!_engineAvailable()) return _unavailable() || { ok: false, reason: 'unsupported' };

  const res = _call('attach', win, opts);
  if (res && res.ok && id != null) {
    _nativeShape.set(id, true);
    try { win.once('closed', () => { _nativeShape.delete(id); }); } catch { }
  }
  return res;
}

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
let _glassTint = Object.freeze(_tintFromEnv() || { r: 24, g: 20, b: 20, a: 0.349 });
const GLASS_TINT_DEFAULT_A = _glassTint.a;
const GLASS_TINT_USER_DEFAULT_A = 0.7;

function getGlassTint() { return _glassTint; }

function setGlassAlpha(a) {
  const n = Number(a);
  if (!Number.isFinite(n)) return _glassTint.a;
  const floor = IS_WIN ? require('./glassTintPref').tintFloor('glassTint') : 0;
  const clamped = Math.max(floor, Math.min(1, n));
  _glassTint = Object.freeze({ ..._glassTint, a: clamped });
  return clamped;
}

const MAC_TINT_RGB = Object.freeze({ r: 18, g: 18, b: 18 });
const MAC_OVERLAY_ALPHA_DEFAULT = 0.86;
const MAC_STRIP_ALPHA_DEFAULT   = 0.52;
const MAC_STRIP_SOLID_ALPHA_DEFAULT = 0.88;

const MAC_OVERLAY_ALPHA_USER_DEFAULT = 0;

function macStripShadeCss() {
  return require('./glassShade').css(_glassTint.a, { liquid: _macLiquidGlass });
}

function setGlassFit(win, fit) {
  if (!IS_MAC || !_macLiquidGlass || !bd || typeof bd.setGlassFit !== 'function') return false;
  if (!win || win.isDestroyed?.()) return false;
  try {
    const res = bd.setGlassFit(win, !!fit);
    return !!(res && res.ok && res.fitted);
  } catch { return false; }
}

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
    const sh = require('./glassShade').shade(_glassTint.a, { liquid: _macLiquidGlass })
      || { r, g, b, a: macStripAlpha(_glassTint.a) };
    const res = bd.setTint(win, { r: sh.r, g: sh.g, b: sh.b, a: sh.a });
    return !!(res && res.ok && res.applied !== false);
  } catch {
    return false;
  }
}

let _macLiquidGlass = false;

function macStripAlpha(overlayAlpha) {
  const n = Number(overlayAlpha);
  if (!Number.isFinite(n)) return MAC_STRIP_ALPHA_DEFAULT;
  return require('./glassShade').shade(Math.min(1, n), { liquid: _macLiquidGlass }).darkA;
}

function macStripSolidAlpha(overlayAlpha) {
  const n = Number(overlayAlpha);
  if (!Number.isFinite(n)) return MAC_STRIP_SOLID_ALPHA_DEFAULT;
  return Math.max(0, Math.min(1, n * (MAC_STRIP_SOLID_ALPHA_DEFAULT / MAC_OVERLAY_ALPHA_DEFAULT)));
}

function macStripVars(overlayAlpha) {
  const shadeCss = require('./glassShade').css(overlayAlpha, { liquid: _macLiquidGlass })
    || macTintCss(macStripAlpha(overlayAlpha));
  return {
    '--bg':              shadeCss,
    '--bg-solid':        macTintCss(macStripSolidAlpha(Math.max(0, Number(overlayAlpha) || 0))),
    '--qm-glass-shade':  shadeCss,
    '--qm-read-plate':   require('./glassShade').readPlateCss(overlayAlpha, { liquid: _macLiquidGlass }),
  };
}

function macTintCss(alpha) {
  const n = Number(alpha);
  const a = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : MAC_OVERLAY_ALPHA_DEFAULT;
  const { r, g, b } = MAC_TINT_RGB;
  return `rgba(${r},${g},${b},${Math.round(a * 1000) / 1000})`;
}

function wcaGradientColor(tint) {
  const t = tint || _glassTint;
  const b255 = (v) => Math.max(0, Math.min(255, Math.round(v))) >>> 0;
  const a255 = Math.max(1, b255((t.a == null ? 1 : t.a) * 255));
  return ((a255 << 24) | (b255(t.b) << 16) | (b255(t.g) << 8) | b255(t.r)) >>> 0;
}

const MAC_MATERIAL = String(process.env.QM_MAC_MATERIAL || 'popover').trim();

function setMacLiquidGlass(on) { _macLiquidGlass = !!on; }

const MAC_LIQUID_LOOK_OPACITY = String(process.env.QM_LIQUID_LOOK || '').trim() === 'inactive' ? 0 : 1;
const MAC_LIQUID_ALWAYS_ACTIVE = MAC_LIQUID_LOOK_OPACITY === 1 && String(process.env.QM_LIQUID_ACTIVE || '').trim() !== '0';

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

function setShape(win, shape) { return _call('setShape', win, shape); }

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
function probe(win) { return _call('probe', win); }
function glassProbe(win) { return bd && typeof bd.glassProbe === 'function' ? _call('glassProbe', win) : { ok: false, reason: 'unsupported' }; }

function deactivateApp() {
  if (!bd || !SUPPORTED_PLATFORM || typeof bd.deactivateApp !== 'function') {
    return { ok: false, reason: 'unsupported' };
  }
  try { return bd.deactivateApp() || { ok: true }; }
  catch (e) { return { ok: false, reason: 'threw', detail: String(e) }; }
}


let _capsCache = null;
function capabilities() {
  if (_capsCache) return _capsCache;
  let caps = {};
  try {
    const d = diagnostics();
    if (d && d.native && d.native.capabilities) caps = d.native.capabilities;
  } catch { caps = {}; }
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
    optOut: _optOut,
    forceOn: _forceOn,
    packaged: _isPackaged(),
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
