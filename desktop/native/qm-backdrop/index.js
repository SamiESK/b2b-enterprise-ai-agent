'use strict';


const path = require('path');


const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const SUPPORTED_PLATFORM = IS_WIN || IS_MAC;

let _disabled = process.env.QM_NO_NATIVE_GLASS === '1';

function setDisabled(v) {
  _disabled = !!v;
  if (_disabled) {
    try { detachAll(); } catch { }
  }
}
function isDisabled() { return _disabled; }


function _candidatePaths() {
  if (process.env.QM_BACKDROP_BINARY) return [process.env.QM_BACKDROP_BINARY];
  const out = [];
  const arch = process.arch;
  const rel = path.join('prebuilds', `${process.platform}-${arch}`, 'qm_backdrop.node');
  const here = path.join(__dirname, rel);
  out.push(here);
  if (here.includes(`app.asar${path.sep}`)) {
    out.push(here.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`));
  }
  if (process.resourcesPath) {
    out.push(path.join(process.resourcesPath, 'qm-backdrop', 'qm_backdrop.node'));
  }
  out.push(path.join(__dirname, 'build', 'Release', 'qm_backdrop.node'));
  out.push(path.join(__dirname, 'build', 'Debug', 'qm_backdrop.node'));
  return out;
}

const REQUIRED = ['capabilities', 'shapeApiVersion', 'attach', 'setMaterial', 'setShape',
                  'animateShape', 'reassert', 'metrics', 'detach', 'detachAll'];

let addon = null;
let loadError = null;
let loadedFrom = null;
let loadAttempts = 0;

const LOAD_WINDOW_MS = 120000;
const LOAD_RETRY_MS = 1500;
let _lastLoadAttempt = 0;
let _firstLoadAttempt = 0;
let _gaveUp = false;

function _ensureAddon() {
  if (addon) return addon;
  if (!SUPPORTED_PLATFORM) {
    loadError = `unsupported platform ${process.platform} (this module is win32 + darwin)`;
    return null;
  }
  if (_gaveUp) return null;

  const now = Date.now();
  if (loadAttempts > 0 && (now - _lastLoadAttempt) < LOAD_RETRY_MS) return null;
  _lastLoadAttempt = now;
  if (!_firstLoadAttempt) _firstLoadAttempt = now;
  loadAttempts++;

  const tried = [];
  for (const p of _candidatePaths()) {
    try {
      const mod = require(p);
      const missing = REQUIRED.filter((fn) => typeof mod[fn] !== 'function');
      if (missing.length) {
        tried.push(`${p}: STALE BINARY — missing ${missing.join(', ')}`);
        continue;
      }
      addon = mod;
      loadedFrom = p;
      loadError = null;
      if (loadAttempts > 1) {
        console.warn(`[qm-backdrop] native glass recovered on attempt ${loadAttempts} — loaded ${p}`);
      }
      return addon;
    } catch (e) {
      tried.push(`${p}: ${e && e.message ? e.message : String(e)}`);
    }
  }
  loadError = tried.join(' | ');
  if (tried.some((t) => t.includes('STALE BINARY'))) _gaveUp = true;
  else if ((now - _firstLoadAttempt) >= LOAD_WINDOW_MS) _gaveUp = true;
  if (_gaveUp) {
    console.warn(
      `[qm-backdrop] native glass unavailable after ${loadAttempts} attempts over ` +
      `${Math.round((now - _firstLoadAttempt) / 1000)}s — windows will paint their ` +
      `opaque fallback. Tried: ${loadError}`
    );
  }
  return null;
}

_ensureAddon();

const byHwnd = new Map();
const byWinId = new Map();

let _screenHooked = false;
let _quitHooked = false;

function _log(...args) {
  if (process.env.QM_BACKDROP_DEBUG === '1') console.log('[qm-backdrop]', ...args);
}

function _electron() {
  try {
    return require('electron');
  } catch {
    return null;
  }
}

function _hwndBuffer(win) {
  try {
    if (!win || typeof win.getNativeWindowHandle !== 'function') return null;
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return null;
    const buf = win.getNativeWindowHandle();
    if (!buf || buf.length < 4) return null;
    return buf;
  } catch {
    return null;
  }
}

function _keyOf(buf) {
  return buf.toString('hex');
}

const DPI_CAN_MISS_THE_WINDOW = IS_WIN;

function windowScale(m, cb) {
  if (!m || !cb) return 1;
  const dpi = Number(m.dpi) > 0 ? Number(m.dpi) : 96;
  const rx = Number(m.clientW) / Number(cb.width);
  const ry = Number(m.clientH) / Number(cb.height);
  if (!Number.isFinite(rx) || !Number.isFinite(ry) || rx <= 0 || ry <= 0) return 1;
  if (Math.abs(rx - ry) > 0.02 * Math.max(rx, ry)) return 1;
  const k = ((rx + ry) / 2) / (dpi / 96);
  if (k < 0.5 || k > 3) return 1;
  return Math.abs(k - 1) < 0.01 ? 1 : k;
}

function _scaleShape(s, k) {
  if (k === 1 || !s || typeof s !== 'object') return s;
  const out = { ...s };
  for (const f of ['x', 'y', 'w', 'h']) if (Number.isFinite(s[f])) out[f] = s[f] * k;
  const r = s.radius;
  if (Number.isFinite(r)) out.radius = r * k;
  else if (r && typeof r === 'object') {
    out.radius = { ...r };
    for (const c of ['tl', 'tr', 'bl', 'br']) if (Number.isFinite(r[c])) out.radius[c] = r[c] * k;
  }
  return out;
}

function _contentBounds(win) {
  try {
    if (!win || typeof win.getContentBounds !== 'function') return null;
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return null;
    return win.getContentBounds();
  } catch { return null; }
}

function _liveMetrics(hwndBuf) {
  try {
    const m = addon.metrics(hwndBuf);
    return m && m.ok !== false && m.valid !== false ? m : null;
  } catch { return null; }
}

function _scaleFor(entry, metrics) {
  if (!DPI_CAN_MISS_THE_WINDOW || !entry || entry.units !== 'logical') return 1;
  const m = metrics || _liveMetrics(entry.hwndBuf);
  const cb = _contentBounds(entry.win);
  const k = windowScale(m, cb);
  if (k !== entry.scaleK) {
    const was = entry.scaleK;
    entry.scaleK = k;
    if (k !== 1 || (was !== undefined && was !== 1)) {
      console.log(`[qm-backdrop] window ${cb ? `${cb.width}x${cb.height}` : '?'} is ${m ? `${m.clientW}x${m.clientH}` : '?'} px at DPI ${m ? m.dpi : '?'}: ` +
        (k === 1 ? 'glass drawn as asked again' : `glass drawn x${k.toFixed(3)} (Windows Text size above 100%?)`));
    }
  }
  return k;
}

function _entryFor(win) {
  if (!win) return null;
  const id = typeof win.id === 'number' ? win.id : null;
  if (id != null) {
    const key = byWinId.get(id);
    if (key && byHwnd.has(key)) return byHwnd.get(key);
  }
  const buf = _hwndBuffer(win);
  if (!buf) return null;
  return byHwnd.get(_keyOf(buf)) || null;
}

function _fail(reason, extra) {
  return Object.assign({ ok: false, reason }, extra || {});
}

let _glowStrokes = null;
function _glowIsStrokes() {
  if (_glowStrokes !== null) return _glowStrokes;
  try { _glowStrokes = !!(addon.capabilities() || {}).glowRings; } catch { return false; }
  return _glowStrokes;
}

function _unsupported() {
  if (!SUPPORTED_PLATFORM) return _fail('unsupported-platform', { platform: process.platform });
  if (_disabled) return _fail('disabled', { note: 'QM_NO_NATIVE_GLASS / disableNativeGlass' });
  if (!_ensureAddon()) return _fail('addon-not-loaded', { loadError, loadAttempts });
  return null;
}


function _addListener(entry, emitter, event, fn) {
  try {
    emitter.on(event, fn);
    entry.listeners.push([emitter, event, fn]);
  } catch { }
}

function _removeListeners(entry) {
  for (const [emitter, event, fn] of entry.listeners) {
    try { emitter.removeListener(event, fn); } catch { }
  }
  entry.listeners.length = 0;
}

function _refresh(entry, why) {
  if (!addon || !entry || entry.dead) return;
  let m;
  try {
    m = addon.metrics(entry.hwndBuf);
  } catch (e) {
    _log('metrics threw', e && e.message);
    return;
  }
  if (!m || !m.ok) {
    _teardown(entry, 'window-gone');
    return;
  }
  if (m.valid === false) return;
  try { addon.reassert(entry.hwndBuf); } catch { }

  const prev = entry.metrics;
  const changed = !prev || prev.clientW !== m.clientW || prev.clientH !== m.clientH ||
                  prev.dpi !== m.dpi;
  entry.metrics = m;
  if (!changed) return;
  _log('refresh', why, m.clientW + 'x' + m.clientH, 'dpi', m.dpi);
  try {
    addon.setShape(entry.hwndBuf, _scaleShape(entry.shape, _scaleFor(entry, m)), { units: entry.units });
  } catch (e) {
    _log('refresh apply failed', e && e.message);
  }
}

function _scheduleRefresh(entry, why) {
  if (entry.dead) return;
  if (entry.refreshTimer) return;
  entry.refreshTimer = setTimeout(() => {
    entry.refreshTimer = null;
    _refresh(entry, why);
  }, 40);
  if (entry.refreshTimer.unref) entry.refreshTimer.unref();
}

function _hookScreen() {
  if (_screenHooked) return;
  const e = _electron();
  if (!e || !e.screen) return;
  try {
    e.screen.on('display-metrics-changed', () => {
      for (const entry of byHwnd.values()) _scheduleRefresh(entry, 'display-metrics-changed');
    });
    _screenHooked = true;
  } catch { }
}

function _hookQuit() {
  if (_quitHooked) return;
  const e = _electron();
  if (!e || !e.app) return;
  try {
    e.app.once('will-quit', () => { try { detachAll(); } catch { } });
    _quitHooked = true;
  } catch { }
}

function _teardown(entry, why) {
  if (!entry || entry.dead) return;
  entry.dead = true;
  if (entry.refreshTimer) { clearTimeout(entry.refreshTimer); entry.refreshTimer = null; }
  _removeListeners(entry);
  byHwnd.delete(entry.key);
  if (entry.winId != null) byWinId.delete(entry.winId);
  try {
    if (addon) addon.detach(entry.hwndBuf);
  } catch (e) {
    _log('native detach threw', e && e.message);
  }
  _log('detached', why, entry.key);
}


function isSupported() {
  if (!SUPPORTED_PLATFORM || _disabled || !_ensureAddon()) return false;
  try {
    const caps = addon.capabilities();
    return !!(caps && caps.buildOk);
  } catch {
    return false;
  }
}

function attach(win, opts) {
  const bad = _unsupported();
  if (bad) return bad;
  if (!win || typeof win.getNativeWindowHandle !== 'function') {
    return _fail('bad-window', { note: 'expected a BrowserWindow' });
  }
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) {
    return _fail('window-destroyed');
  }

  const hwndBuf = _hwndBuffer(win);
  if (!hwndBuf) return _fail('no-hwnd');
  const key = _keyOf(hwndBuf);

  const existing = byHwnd.get(key);
  if (existing) _teardown(existing, 're-attach');

  const o = opts && typeof opts === 'object' ? opts : {};
  const units = o.units === 'physical' ? 'physical' : 'logical';
  const materialOpts = {
    material: o.material === 'none' ? 'none' : 'acrylic',
    hostBrush: o.hostBrush !== false,
    tint: o.tint === undefined ? null : o.tint,
  };

  const k0 = DPI_CAN_MISS_THE_WINDOW && units === 'logical' ? windowScale(_liveMetrics(hwndBuf), _contentBounds(win)) : 1;
  let res;
  try {
    res = addon.attach(hwndBuf, {
      material: materialOpts.material,
      hostBrush: materialOpts.hostBrush,
      tint: materialOpts.tint,
      topmost: !!o.topmost,
      killSystemBackdrop: o.killSystemBackdrop !== false,
      disableDwmRounding: o.disableDwmRounding !== false,
      units,
      shape: o.shape && typeof o.shape === 'object' ? _scaleShape(o.shape, k0) : undefined,
    });
  } catch (e) {
    return _fail('native-threw', { detail: e && e.message ? e.message : String(e) });
  }
  if (!res || !res.ok) return Object.assign({ ok: false, reason: 'attach-failed' }, res || {});

  const entry = {
    key,
    hwndBuf,
    winId: typeof win.id === 'number' ? win.id : null,
    win,
    units,
    materialOpts,
    shape: o.shape && typeof o.shape === 'object' ? o.shape : {},
    metrics: { clientW: res.clientW, clientH: res.clientH, dpi: res.dpi },
    listeners: [],
    refreshTimer: null,
    dead: false,
    scaleK: 1,
  };
  byHwnd.set(key, entry);
  if (entry.winId != null) byWinId.set(entry.winId, key);
  const k1 = _scaleFor(entry, { clientW: res.clientW, clientH: res.clientH, dpi: res.dpi });
  if (k1 !== k0) {
    try { addon.setShape(hwndBuf, _scaleShape(entry.shape, k1), { units }); } catch { }
  }

  _addListener(entry, win, 'resize', () => _scheduleRefresh(entry, 'resize'));
  _addListener(entry, win, 'move', () => _scheduleRefresh(entry, 'move'));
  _addListener(entry, win, 'restore', () => _scheduleRefresh(entry, 'restore'));
  _addListener(entry, win, 'show', () => _scheduleRefresh(entry, 'show'));

  _addListener(entry, win, 'closed', () => _teardown(entry, 'closed'));

  _hookScreen();
  _hookQuit();

  _log('attached', key, res);
  return res;
}

function setMaterial(win, material) {
  const bad = _unsupported();
  if (bad) return bad;
  const entry = _entryFor(win);
  if (!entry) return _fail('not-attached');

  const o = typeof material === 'string' ? { material } : (material || {});
  if (o.material !== undefined) entry.materialOpts.material = o.material === 'none' ? 'none' : String(o.material);
  if (o.hostBrush !== undefined) entry.materialOpts.hostBrush = o.hostBrush !== false;
  if (o.tint !== undefined) entry.materialOpts.tint = o.tint;
  if (o.glassTint !== undefined) entry.materialOpts.glassTint = o.glassTint;

  try {
    return addon.setMaterial(entry.hwndBuf, entry.materialOpts);
  } catch (e) {
    return _fail('native-threw', { detail: e && e.message ? e.message : String(e) });
  }
}

function setShape(win, shape) {
  const bad = _unsupported();
  if (bad) return bad;
  const entry = _entryFor(win);
  if (!entry) return _fail('not-attached');
  const s = shape && typeof shape === 'object' ? shape : {};
  try {
    const res = addon.setShape(entry.hwndBuf, _scaleShape(s, _scaleFor(entry)), { units: entry.units });
    if (res && res.ok) {
      entry.shape = s;
      entry.metrics = { clientW: res.clientW, clientH: res.clientH, dpi: res.dpi };
    }
    return res;
  } catch (e) {
    return _fail('native-threw', { detail: e && e.message ? e.message : String(e) });
  }
}

function setGlassFit(win, fit) {
  const bad = _unsupported();
  if (bad) return bad;
  if (typeof addon.setGlassFit !== 'function') return _fail('unsupported-binary');
  const entry = _entryFor(win);
  if (!entry) return _fail('not-attached');
  try { return addon.setGlassFit(entry.hwndBuf, !!fit); } catch (e) {
    return _fail('native-threw', { detail: e && e.message ? e.message : String(e) });
  }
}

function setEdge(win, spec) {
  const bad = _unsupported();
  if (bad) return bad;
  if (typeof addon.setEdge !== 'function') return _fail('unsupported-binary');
  const entry = _entryFor(win);
  if (!entry) return _fail('not-attached');
  const s = spec && typeof spec === 'object' ? spec : {};
  if (!Number.isFinite(s.opacity)) return _fail('bad-args', { note: 'expected { opacity: 0..1 }' });
  const out = { opacity: s.opacity };
  for (const k of ['ms', 'delayMs', 'from']) if (Number.isFinite(s[k])) out[k] = s[k];
  if (s.easing !== undefined) out.easing = s.easing;
  if (s.style && typeof s.style === 'object') {
    const st = {};
    for (const k of ['light', 'dark', 'glow', 'glowRadius', 'glowOffset']) {
      if (Number.isFinite(s.style[k])) st[k] = s.style[k];
    }
    out.style = st;
  }
  if (IS_WIN && !_glowIsStrokes()) out.style = { ...(out.style || {}), glow: 0 };
  try {
    return addon.setEdge(entry.hwndBuf, out);
  } catch (e) {
    return _fail('native-threw', { detail: e && e.message ? e.message : String(e) });
  }
}

function setTint(win, tint) {
  const bad = _unsupported();
  if (bad) return bad;
  if (typeof addon.setTint !== 'function') return _fail('unsupported-binary');
  const entry = _entryFor(win);
  if (!entry) return _fail('not-attached');
  const t = tint && typeof tint === 'object' ? tint : {};
  try {
    return addon.setTint(entry.hwndBuf, { r: t.r, g: t.g, b: t.b, a: t.a });
  } catch (e) {
    return _fail('native-threw', { detail: e && e.message ? e.message : String(e) });
  }
}

function deactivateApp() {
  const bad = _unsupported();
  if (bad) return bad;
  if (typeof addon.deactivateApp !== 'function') return _fail('unsupported-binary');
  try {
    return addon.deactivateApp();
  } catch (e) {
    return _fail('native-threw', { detail: e && e.message ? e.message : String(e) });
  }
}


const MAX_KEY_FRAMES = 16;

const PCT_RE = /^\s*(?:\d+(?:\.\d+)?|\.\d+)\s*%\s*$/;

function _absent(v) { return v === undefined || v === null; }

function _isEasingSpec(e) {
  if (typeof e === 'string') return true;
  return Array.isArray(e) && e.length >= 4 && e.slice(0, 4).every((n) => Number.isFinite(n));
}

function _radiusReason(r, where) {
  if (_absent(r)) return `${where} has no radius (an omitted radius parses as 0 — a corner pop mid-morph)`;
  const one = (v, what) => {
    if (typeof v === 'string') {
      return PCT_RE.test(v) ? null : `${where} ${what} is not a '50%'-style string`;
    }
    if (!Number.isFinite(v)) return `${where} ${what} is not a finite number`;
    if (v < 0) return `${where} ${what} is negative`;
    return null;
  };
  if (typeof r === 'object') {
    let seen = 0;
    for (const k of ['tl', 'tr', 'bl', 'br']) {
      if (_absent(r[k])) continue;
      const why = one(r[k], `radius.${k}`);
      if (why) return why;
      seen += 1;
    }
    return seen ? null : `${where} radius object has none of tl/tr/bl/br`;
  }
  return one(r, 'radius');
}

function _validateFrames(frames) {
  if (!Array.isArray(frames)) return 'frames must be an array';
  if (frames.length < 2) return 'frames needs at least 2 key frames (one frame is the { to } form)';
  if (frames.length > MAX_KEY_FRAMES) {
    return `frames has ${frames.length} key frames (max ${MAX_KEY_FRAMES})`;
  }

  let prev = -1;
  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i];
    const where = `frame ${i}`;
    if (!f || typeof f !== 'object' || Array.isArray(f)) return `${where} is not an object`;

    if (!Number.isFinite(f.at)) return `${where} has no finite \`at\``;
    if (f.at < 0 || f.at > 1) return `${where} \`at\` is outside [0,1]`;
    if (f.at <= prev) return `${where} \`at\` (${f.at}) is not greater than the previous (${prev})`;
    prev = f.at;

    for (const k of ['x', 'y', 'w', 'h']) {
      if (_absent(f[k])) continue;
      if (!Number.isFinite(f[k])) return `${where} \`${k}\` is not a finite number`;
      if ((k === 'w' || k === 'h') && f[k] < 0) return `${where} \`${k}\` is negative`;
    }

    const badRadius = _radiusReason(f.radius, where);
    if (badRadius) return badRadius;

    if (!_absent(f.easing) && !_isEasingSpec(f.easing)) {
      return `${where} \`easing\` is not a 4-number bezier or a keyword`;
    }
  }

  if (frames[frames.length - 1].at !== 1) {
    return 'the last frame\'s `at` must be exactly 1';
  }
  return null;
}

let _shapeApiCache = null;

function _shapeApi() {
  if (_shapeApiCache != null) return _shapeApiCache;
  let v = 0;
  try {
    if (addon && typeof addon.shapeApiVersion === 'function') v = addon.shapeApiVersion();
  } catch { v = 0; }
  _shapeApiCache = Number.isFinite(v) ? v : 0;
  return _shapeApiCache;
}

function animateShape(win, spec) {
  const bad = _unsupported();
  if (bad) return bad;
  const entry = _entryFor(win);
  if (!entry) return _fail('not-attached');
  if (!spec || typeof spec !== 'object') {
    return _fail('bad-args', { note: 'expected { to, ms } or { frames, ms }' });
  }

  const payload = {
    ms: Number.isFinite(spec.ms) ? spec.ms : 300,
    easing: spec.easing,
    units: entry.units,
  };

  const k = _scaleFor(entry);
  let resting;
  if (!_absent(spec.frames)) {
    const api = _shapeApi();
    if (api < 2) {
      return _fail('stale-binary', { note: `shapeApiVersion ${api} < 2 — rebuild native/qm-backdrop` });
    }
    const why = _validateFrames(spec.frames);
    if (why) return _fail('bad-frames', { note: why });
    payload.frames = spec.frames.map((f) => _scaleShape(f, k));
    resting = spec.frames[spec.frames.length - 1];
    if (!_absent(spec.cornerFrames)) {
      const cf = spec.cornerFrames;
      const ok = !_validateFrames(cf) && cf.length === spec.frames.length
        && cf.every((f, i) => f && f.at === spec.frames[i].at);
      if (ok) payload.cornerFrames = cf.map((f) => _scaleShape(f, k));
    }
  } else {
    resting = spec.to && typeof spec.to === 'object' ? spec.to : {};
    payload.to = _scaleShape(resting, k);
    if (spec.from && typeof spec.from === 'object') payload.from = _scaleShape(spec.from, k);
  }

  try {
    const res = addon.animateShape(entry.hwndBuf, payload);
    if (res && res.ok) {
      entry.shape = {
        x: resting.x, y: resting.y, w: resting.w, h: resting.h, radius: resting.radius,
      };
    }
    return res;
  } catch (e) {
    return _fail('native-threw', { detail: e && e.message ? e.message : String(e) });
  }
}

function detach(win) {
  if (!SUPPORTED_PLATFORM) return { ok: true, noop: true, platform: process.platform };
  const entry = _entryFor(win);
  if (!entry) return { ok: true, wasAttached: false };
  _teardown(entry, 'explicit');
  return { ok: true, wasAttached: true };
}

function detachAll() {
  if (!SUPPORTED_PLATFORM) return { ok: true, detached: 0, noop: true };
  let n = 0;
  for (const entry of Array.from(byHwnd.values())) { _teardown(entry, 'detach-all'); n += 1; }
  byHwnd.clear();
  byWinId.clear();
  try { if (addon) addon.detachAll(); } catch { }
  return { ok: true, detached: n };
}

function metrics(win) {
  const bad = _unsupported();
  if (bad) return bad;
  const buf = _hwndBuffer(win);
  if (!buf) return _fail('no-hwnd');
  try {
    return addon.metrics(buf);
  } catch (e) {
    return _fail('native-threw', { detail: e && e.message ? e.message : String(e) });
  }
}

function probe(win) {
  const bad = _unsupported();
  if (bad) return bad;
  if (typeof addon.probe !== 'function') return _fail('unsupported');
  const buf = _hwndBuffer(win);
  if (!buf) return _fail('no-hwnd');
  try {
    return addon.probe(buf);
  } catch (e) {
    return _fail('native-threw', { detail: e && e.message ? e.message : String(e) });
  }
}

function diagnostics() {
  const d = {
    platform: process.platform,
    arch: process.arch,
    supported: isSupported(),
    loadAttempts,
    disabled: _disabled,
    addonLoaded: !!addon,
    loadedFrom,
    loadError,
    attached: byHwnd.size,
  };
  if (addon) {
    try { d.capabilities = addon.capabilities(); } catch (e) { d.capabilitiesError = e && e.message; }
  }
  return d;
}

function glassProbe(win) {
  const bad = _unsupported();
  if (bad) return bad;
  if (!addon || typeof addon.glassProbe !== 'function') return _fail('unsupported');
  const buf = _hwndBuffer(win);
  if (!buf) return _fail('no-hwnd');
  try { return addon.glassProbe(buf); } catch (e) { return _fail('native-threw', { detail: e && e.message ? e.message : String(e) }); }
}

function pinGlassLook(win, opacity, activeLook) {
  const bad = _unsupported();
  if (bad) return bad;
  if (!addon || typeof addon.pinGlassLook !== 'function') return _fail('unsupported');
  const buf = _hwndBuffer(win);
  if (!buf) return _fail('no-hwnd');
  try { return addon.pinGlassLook(buf, opacity, !!activeLook); } catch (e) { return _fail('native-threw', { detail: e && e.message ? e.message : String(e) }); }
}

function glassLookStats(win) {
  const bad = _unsupported();
  if (bad) return bad;
  if (!addon || typeof addon.glassLookStats !== 'function') return _fail('unsupported');
  const buf = _hwndBuffer(win);
  if (!buf) return _fail('no-hwnd');
  try { return addon.glassLookStats(buf); } catch (e) { return _fail('native-threw', { detail: e && e.message ? e.message : String(e) }); }
}

module.exports = {
  glassProbe,
  pinGlassLook,
  glassLookStats,
  isSupported,
  attach,
  setMaterial,
  setShape,
  setTint,
  setGlassFit,
  setEdge,
  deactivateApp,
  animateShape,
  detach,
  detachAll,
  metrics,
  probe,
  setDisabled,
  isDisabled,
  diagnostics,
  _validateFrames,
  windowScale,
  MAX_KEY_FRAMES,
};
