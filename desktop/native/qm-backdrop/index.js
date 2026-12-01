'use strict';

/**
 * qm-backdrop — a real native material hosted behind an Electron window's web
 * content, animated by the OS compositor, WITHOUT ever resizing the OS window.
 *
 * Why this exists: the pill -> panel morph used to animate the OS window bounds
 * ~30x/second, because a native material paints the whole window rect, so the
 * window had to *be* the shape. Every one of those frames is a resize round trip
 * with a browser-process lock in the middle. That is structurally laggy, not
 * tunable. Here the window stays still and a CLIP animates instead, at vsync.
 *
 * ── ONE CONTRACT, TWO IMPLEMENTATIONS ──────────────────────────────────────
 *   win32   src/backdrop.cpp   Windows.UI.Composition: a SpriteVisual with a
 *                              host-backdrop acrylic brush, clipped by a
 *                              CompositionRectangleClip on the DWM thread.
 *   darwin  src/vibrancy.mm    An NSVisualEffectView inserted below Chromium's
 *                              content view, clipped by a CALayer mask animated
 *                              on the Core Animation render server.
 *
 * They export an IDENTICAL N-API surface, which is the whole point: this file,
 * lib/backdrop.js, windowManager's morph, and the packaging entries exist ONCE.
 * A second module with its own JS facade was the obvious move and the wrong one —
 * four separate bugs in this subsystem came from two parallel copies of the same
 * thing drifting apart.
 *
 * ── SAFETY CONTRACT ────────────────────────────────────────────────────────
 * Every export is safe to call on ANY platform and in ANY state. On an
 * unsupported platform they no-op and isSupported() returns false. Nothing here
 * throws for an expected condition; failures come back as { ok: false, reason }.
 * A backdrop that cannot be created must never take a window down.
 *
 * ── UNITS ──────────────────────────────────────────────────────────────────
 * Shapes are in DIPs (the units Electron's getBounds() and CSS use).
 *
 * The two platforms get there differently, and the difference is INVERTED:
 *   · win32 measures the client area in PHYSICAL pixels, so the native layer
 *     multiplies DIPs by the window's LIVE DPI scale. `units: 'physical'`
 *     bypasses that.
 *   · darwin's NSView/CALayer geometry is already LOGICAL, so DIPs pass straight
 *     through with no scale multiply at all. Applying one would double the glass
 *     on every Retina display. `units: 'physical'` is therefore accepted and
 *     IGNORED there, and says so in the result.
 *
 * API
 *   isSupported()                     -> boolean
 *   attach(win, opts?)                -> { ok, ...diagnostics }
 *   setMaterial(win, 'acrylic'|'none'|opts) -> { ok, ... }
 *   setShape(win, { x, y, w, h, radius })   -> { ok, ... }
 *   animateShape(win, { from?, to, ms, easing? })            -> { ok, ... }
 *   animateShape(win, { frames: [{ at, ...shape, easing? }], ms, easing? })
 *                                     -> { ok, ... }   (both return at once)
 *   detach(win)                       -> { ok, ... }
 *   detachAll()                       -> { ok, detached }
 *   metrics(win)                      -> { ok, clientW, clientH, dpi, scale }
 *   setDisabled(bool) / isDisabled()  -> honour the app's native-glass kill switch
 *   diagnostics()                     -> load/capability report for logging
 */

const path = require('path');

// ── platform + kill switch ──────────────────────────────────────────────────

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
// The platforms with a real shaped-material implementation behind this contract.
// win32 -> src/backdrop.cpp (Windows.UI.Composition RectangleClip)
// darwin -> src/vibrancy.mm (NSVisualEffectView + an animated CALayer mask)
// Everything else has no native glass and every entry point below no-ops loudly.
const SUPPORTED_PLATFORM = IS_WIN || IS_MAC;

// Same opt-out switch as lib/windowManager.js's koffi glass path: the env var
// QM_NO_NATIVE_GLASS=1 and the 'disableNativeGlass' store key (tray toggle),
// which main.js forwards via windowManager.setGlassDisabled(). Call
// setDisabled() from the same place so ONE toggle turns off ALL native window
// effects — a user in safe mode must not get half of them back.
let _disabled = process.env.QM_NO_NATIVE_GLASS === '1';

function setDisabled(v) {
  _disabled = !!v;
  if (_disabled) {
    // Anything already attached has to go, or "safe mode" leaves live
    // composition targets on the windows it was meant to remove them from.
    try { detachAll(); } catch { /* never throw from a kill switch */ }
  }
}
function isDisabled() { return _disabled; }

// ── addon loading ───────────────────────────────────────────────────────────

// Ordered so a packaged app finds its shipped binary first, a dev tree finds
// its build/ output, and an explicit override always wins.
//
// The .unpacked and resourcesPath entries are the packaging escape hatches: a
// .node cannot be dlopen'd from inside app.asar without Electron copying it to
// a temp dir first, so it MUST be asarUnpack'd (or shipped via extraResources).
// Electron normally redirects the app.asar path to app.asar.unpacked by itself;
// the explicit rewrite below is there so a redirect that does not happen shows
// up as "it worked anyway" rather than as a silent missing backdrop.
function _candidatePaths() {
  // AN EXPLICIT OVERRIDE IS THE WHOLE LIST, not the first guess. Falling through
  // to the discovered paths meant "load exactly this .node" could quietly load a
  // different one — which is a bad answer to give anybody, and is why the retry
  // tests could not observe a missing binary on a machine that happened to have
  // a real build sitting in prebuilds/.
  if (process.env.QM_BACKDROP_BINARY) return [process.env.QM_BACKDROP_BINARY];
  const out = [];
  const arch = process.arch; // 'x64' | 'arm64'
  // Keyed by PLATFORM as well as arch. One module serves win32 (src/backdrop.cpp,
  // Windows.UI.Composition) and darwin (src/vibrancy.mm, NSVisualEffectView +
  // CALayer); they export an identical N-API surface, so everything above this
  // line — this file, lib/backdrop.js, windowManager, the packaging entries —
  // exists exactly ONCE and cannot drift between platforms.
  const rel = path.join('prebuilds', `${process.platform}-${arch}`, 'qm_backdrop.node');
  const here = path.join(__dirname, rel);
  out.push(here);
  if (here.includes(`app.asar${path.sep}`)) {
    out.push(here.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`));
  }
  if (process.resourcesPath) {
    // extraResources layout: resources/qm-backdrop/qm_backdrop.node
    out.push(path.join(process.resourcesPath, 'qm-backdrop', 'qm_backdrop.node'));
  }
  out.push(path.join(__dirname, 'build', 'Release', 'qm_backdrop.node'));
  out.push(path.join(__dirname, 'build', 'Debug', 'qm_backdrop.node'));
  return out;
}

// Exports the .node MUST have. A stale binary (source changed, forgot to
// rebuild) presents as "the feature silently does nothing", which is
// indistinguishable from the feature failing — the spike lost a full debugging
// round to exactly that. Name the missing exports instead.
// `shapeApiVersion` is on this list for exactly that reason: a binary built
// before the key-frame form would accept { frames }, ignore it, find no `to`,
// and animate to a FULL-BLEED SQUARE — the loudest possible artefact from the
// quietest possible cause. Named here, a forgotten rebuild is a load-time
// "STALE BINARY — missing shapeApiVersion" instead.
const REQUIRED = ['capabilities', 'shapeApiVersion', 'attach', 'setMaterial', 'setShape',
                  'animateShape', 'reassert', 'metrics', 'detach', 'detachAll'];

let addon = null;
let loadError = null;
let loadedFrom = null;
let loadAttempts = 0;

/**
 * Keep trying for this long into the process's life — see _ensureAddon.
 *
 * THIS USED TO BE A COUNT (four tries) AND THE COUNT WAS THE BUG. Retries are
 * driven by whoever asks next — in practice the 3s glass guard tick — so four
 * tries is about nine seconds, and then the session is permanently glassless.
 * Nine seconds is nowhere near the length of a first-launch Gatekeeper pass
 * over a freshly downloaded bundle this size; the window closed while macOS was
 * still assessing, and the pill stayed black until the user quit and reopened.
 * A clock is the honest bound here, because the thing being waited on is the
 * OS finishing its work, not a number of attempts.
 */
const LOAD_WINDOW_MS = 120000;
/** …and never retry faster than this. dlopen is not free. */
const LOAD_RETRY_MS = 1500;
let _lastLoadAttempt = 0;
let _firstLoadAttempt = 0;
/** Latched once the answer is final — a stale binary, or the window elapsed. */
let _gaveUp = false;

/**
 * Load the .node, and be willing to try again.
 *
 * THE BUG THIS EXISTS FOR: this used to run exactly once, at require time, at
 * module scope. One failed dlopen and `addon` stayed null for the entire
 * process — isSupported() false forever, no backdrop on any window, the pill
 * painting its opaque fallback chrome. The only cure was restarting the app,
 * which is precisely how it presented: a solid black pill on the first launch
 * of a freshly downloaded build, glass on the second.
 *
 * A first launch is the WORST moment to be one-shot about this. macOS is doing
 * first-run work on the bundle right then — quarantine evaluation, Gatekeeper
 * assessment, signature checks on every nested binary — and a dlopen of an
 * unsigned .node inside a quarantined bundle is exactly the kind of thing that
 * fails once and then succeeds forever after. Latching that first answer turns
 * a moment of OS bookkeeping into a permanently degraded session.
 *
 * So: success latches (it cannot change), failure does not. Spaced retries for
 * as long as that first-run work plausibly lasts mean the next caller — the 3s
 * glass guard tick, the next rung change — picks the backdrop up and the window
 * heals itself instead of waiting for the user to quit and reopen.
 */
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
  // A stale binary is a build mistake, not a transient one — no amount of
  // waiting reshapes a wrong .node, so the clock below must not apply to it. `some`, not
  // `every`: the candidate list always contains paths that simply don't exist
  // on this machine, so requiring ALL of them to be stale never fires. Finding
  // one binary and rejecting its shape is the signal.
  if (tried.some((t) => t.includes('STALE BINARY'))) _gaveUp = true;
  // Otherwise the only thing that ends the retrying is the clock. Cheap to keep
  // going: a failed require of a path that isn't there costs a stat, and it is
  // spaced by LOAD_RETRY_MS and only ever runs when something already asked.
  else if ((now - _firstLoadAttempt) >= LOAD_WINDOW_MS) _gaveUp = true;
  // SAY SO. This used to fail in total silence: the load ran once at module
  // scope, nothing logged the outcome, and the only visible symptom was a pill
  // that painted opaque chrome — which looks like a styling choice, not a
  // missing native module.
  if (_gaveUp) {
    console.warn(
      `[qm-backdrop] native glass unavailable after ${loadAttempts} attempts over ` +
      `${Math.round((now - _firstLoadAttempt) / 1000)}s — windows will paint their ` +
      `opaque fallback. Tried: ${loadError}`
    );
  }
  return null;
}

_ensureAddon();   // try immediately; later callers retry if this one missed

// ── registry (keyed by HWND, per the multi-window requirement) ──────────────
//
// The app has a dashboard AND a pill/strip window, and each needs its own
// backdrop. HWND is the key the native side uses, so JS keys by the same thing;
// byWinId is only a fast path so a live BrowserWindow does not have to re-read
// its handle on every call.
const byHwnd = new Map();   // hwndKey(string) -> entry
const byWinId = new Map();  // BrowserWindow.id -> hwndKey

let _screenHooked = false;
let _quitHooked = false;

function _log(...args) {
  if (process.env.QM_BACKDROP_DEBUG === '1') console.log('[qm-backdrop]', ...args);
}

function _electron() {
  try {
    return require('electron');
  } catch {
    return null; // unit tests / non-Electron host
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

// ── THE WINDOW'S OWN SCALE, NOT WINDOWS' DPI (Windows) ──────────────────────
//
// The native side turns DIPs into pixels with the window's DPI
// (GetDpiForWindow / 96). Chromium draws the window at MORE than that when
// Windows' Text size is above 100% (Settings › Accessibility › Text size): it
// multiplies the display's DPI scale by the text scale
// (ui/display/win/screen_win.cc) and sizes the window in those pixels. At Text
// size 117% on a 100% display the 300x300 pill window is 351 px square and its
// page is drawn at 1.17 — and the glass, at 1.00 by the DPI, came out for a
// 300 px window inside it: 1/1.17 of the page, pulled to the window's top-left
// corner. A tester's video (2026-11-02): the resting sliver ~50 px above the
// pill, hovering it did nothing, and the open glass sat above three buttons
// that floated below it with nothing behind them.
//
// So every DIP shape is drawn at the window's REAL pixels per DIP — its client
// size in pixels over its content size in DIPs — divided by the DPI scale the
// native side multiplies by anyway. That is exactly 1 wherever the two agree
// (any display scale with Text size at 100%), and the Text size wherever they
// do not. Only Windows: macOS's native side works in points, which Chromium
// never scales apart from.
const DPI_CAN_MISS_THE_WINDOW = IS_WIN;

/**
 * The factor the native side's DPI multiply is short by. Pure.
 * @param {{clientW:number, clientH:number, dpi:number}|null} m  native metrics (pixels, DPI)
 * @param {{width:number, height:number}|null} cb  win.getContentBounds() (DIPs)
 * @returns {number} 1 when the window and its DPI agree, or when it cannot tell
 */
function windowScale(m, cb) {
  if (!m || !cb) return 1;
  const dpi = Number(m.dpi) > 0 ? Number(m.dpi) : 96;
  const rx = Number(m.clientW) / Number(cb.width);
  const ry = Number(m.clientH) / Number(cb.height);
  if (!Number.isFinite(rx) || !Number.isFinite(ry) || rx <= 0 || ry <= 0) return 1;
  // BOTH AXES SAY IT, OR NEITHER IS BELIEVED: a window read between a resize
  // and its repaint has one side new and one old, and a guess drawn from that
  // would be wrong for a frame. Drawn as asked instead; the resize's own
  // refresh redraws it once both sides agree.
  if (Math.abs(rx - ry) > 0.02 * Math.max(rx, ry)) return 1;
  const k = ((rx + ry) / 2) / (dpi / 96);
  // Text size runs 100–225%. Far outside that is a misread, not a setting.
  if (k < 0.5 || k > 3) return 1;
  // A pixel of rounding (301 for 300) is not a scale.
  return Math.abs(k - 1) < 0.01 ? 1 : k;
}

/** A shape (or key frame) with its DIP numbers drawn at `k`. A percentage
 *  radius is of the pixel box and an omitted w/h is the whole window, so both
 *  are left for the native side; `at`/`easing` ride along untouched. */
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

/** The factor for one window, read fresh (two Win32 calls and one Electron
 *  call: cheap at a frame's rate). Says so when it changes, because a field
 *  log is how a report like the one above gets read. */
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

/** Find the entry for a BrowserWindow, tolerating a destroyed window. */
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

// Whether the loaded Windows binary draws setEdge's glow as strokes
// (`glowRings`). Cached once read: the binary cannot change under a process.
// A read that throws is not cached and counts as no.
let _glowStrokes = null;
function _glowIsStrokes() {
  if (_glowStrokes !== null) return _glowStrokes;
  try { _glowStrokes = !!(addon.capabilities() || {}).glowRings; } catch { return false; }
  return _glowStrokes;
}

function _unsupported() {
  if (!SUPPORTED_PLATFORM) return _fail('unsupported-platform', { platform: process.platform });
  if (_disabled) return _fail('disabled', { note: 'QM_NO_NATIVE_GLASS / disableNativeGlass' });
  // Retry here rather than trusting the answer from require time — a first
  // launch can fail the dlopen while macOS is still assessing the bundle.
  if (!_ensureAddon()) return _fail('addon-not-loaded', { loadError, loadAttempts });
  return null;
}

// ── window event wiring ─────────────────────────────────────────────────────

function _addListener(entry, emitter, event, fn) {
  try {
    emitter.on(event, fn);
    entry.listeners.push([emitter, event, fn]);
  } catch { /* an emitter that refuses a listener is not fatal */ }
}

function _removeListeners(entry) {
  for (const [emitter, event, fn] of entry.listeners) {
    try { emitter.removeListener(event, fn); } catch { /* ignore */ }
  }
  entry.listeners.length = 0;
}

/**
 * Re-read the window's client rect + DPI and re-apply the current shape if
 * either moved. Cheap when nothing changed, so it is safe to hang off resize
 * and move.
 *
 * A shape whose w/h were omitted means "full bleed" and is stored that way, so
 * re-applying it after a resize resolves against the NEW client rect — which is
 * why the shape is remembered as the caller wrote it and not as pixels.
 */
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
    // Window is gone (destroyed without a 'closed' we saw). Clean up.
    _teardown(entry, 'window-gone');
    return;
  }
  // A minimised window is alive but reports a 0x0 client rect. Re-applying a
  // full-bleed shape against that would collapse the clip to nothing and leave
  // the backdrop invisible after restore, so wait for a real rect.
  if (m.valid === false) return;
  // Always re-assert the DWM attributes — three kernel calls, no GPU work, and
  // they are what actually gets lost across window state transitions (Mica
  // creeps back on every style refresh; lib/windowManager.js learned that the
  // hard way). Deliberately NOT setMaterial(): recreating the backdrop brush on
  // every resize tick would risk a visible flicker for no benefit.
  try { addon.reassert(entry.hwndBuf); } catch { /* non-fatal */ }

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
  if (entry.refreshTimer) return;               // coalesce a burst of resizes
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
  } catch { /* screen module unavailable before app ready — retried on next attach */ }
}

function _hookQuit() {
  if (_quitHooked) return;
  const e = _electron();
  if (!e || !e.app) return;
  try {
    // Release composition targets before the process tears down, rather than
    // leaving DWM holding references while Electron shuts the GPU process.
    e.app.once('will-quit', () => { try { detachAll(); } catch { /* ignore */ } });
    _quitHooked = true;
  } catch { /* ignore */ }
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

// ── public API ──────────────────────────────────────────────────────────────

/**
 * True when this process can plausibly host a composition backdrop: win32, the
 * addon loaded, the OS build is new enough, and the kill switch is off.
 *
 * A `true` here is NOT a promise that attach() will succeed — a GPU without
 * composition support still fails at Compositor() creation. Always check the
 * `ok` on attach()'s return and fall back on false.
 */
function isSupported() {
  // _ensureAddon, not a bare `!addon`: this is the gate windowManager consults
  // on every glass guard tick, so it is also the thing that gets us a second
  // chance after a first-launch dlopen failure.
  if (!SUPPORTED_PLATFORM || _disabled || !_ensureAddon()) return false;
  try {
    const caps = addon.capabilities();
    return !!(caps && caps.buildOk);
  } catch {
    return false;
  }
}

/**
 * attach(win, opts) — claim the non-topmost composition layer of `win`'s HWND
 * and paint a backdrop on it.
 *
 * opts:
 *   material            'acrylic' (default) | 'none'
 *   hostBrush           true (default) = CreateHostBackdropBrush (real desktop
 *                       blur); false = CreateBackdropBrush (in-window)
 *   tint                { r, g, b, a } overlay above the blur; a is 0..1
 *   shape               initial { x, y, w, h, radius }; default = full bleed
 *   units               'logical' (default, DIPs) | 'physical'
 *   killSystemBackdrop  true (default) — remove Mica, which otherwise paints
 *                       the full window rect underneath the clipped shape
 *   disableDwmRounding  true (default) — we own the corners now
 *   topmost             false (default). Diagnostic only: the topmost layer
 *                       renders ABOVE the web content, which is not a backdrop.
 *
 * Returns { ok, ...diagnostics }. Never throws.
 */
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

  // Re-attaching the same window is legal and tears the old tree down natively
  // (see SPIKE FACT 10 in backdrop.cpp), but the JS-side listeners must not be
  // doubled up.
  const existing = byHwnd.get(key);
  if (existing) _teardown(existing, 're-attach');

  const o = opts && typeof opts === 'object' ? opts : {};
  const units = o.units === 'physical' ? 'physical' : 'logical';
  const materialOpts = {
    material: o.material === 'none' ? 'none' : 'acrylic',
    hostBrush: o.hostBrush !== false,
    tint: o.tint === undefined ? null : o.tint,
  };

  // The first shape is drawn at the window's own scale too (see windowScale):
  // measured BEFORE attaching, so not even the first frame is drawn short.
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
    // The native layer is written not to throw; this is the last net so a
    // surprise (OOM, a Napi conversion) still cannot take the window down.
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
    // Remembered AS WRITTEN, not as pixels — see _refresh().
    shape: o.shape && typeof o.shape === 'object' ? o.shape : {},
    metrics: { clientW: res.clientW, clientH: res.clientH, dpi: res.dpi },
    listeners: [],
    refreshTimer: null,
    dead: false,
    scaleK: 1,
  };
  byHwnd.set(key, entry);
  if (entry.winId != null) byWinId.set(entry.winId, key);
  // The scale the window settled at once attached; redrawn now if the
  // measurement before attaching missed it (a window not yet laid out).
  const k1 = _scaleFor(entry, { clientW: res.clientW, clientH: res.clientH, dpi: res.dpi });
  if (k1 !== k0) {
    try { addon.setShape(hwndBuf, _scaleShape(entry.shape, k1), { units }); } catch { /* the next refresh redraws it */ }
  }

  // Resize / DPI. The premise of this module is that the window STOPS resizing,
  // but it can still be resized by the user, snapped, or dragged to a monitor
  // with a different scale factor — and the clip is in physical pixels, so all
  // three invalidate it.
  _addListener(entry, win, 'resize', () => _scheduleRefresh(entry, 'resize'));
  _addListener(entry, win, 'move', () => _scheduleRefresh(entry, 'move'));
  // Restore/show: DWM re-evaluates window attributes across state transitions.
  _addListener(entry, win, 'restore', () => _scheduleRefresh(entry, 'restore'));
  _addListener(entry, win, 'show', () => _scheduleRefresh(entry, 'show'));

  // Teardown on 'closed', NOT on 'close'. A 'close' can be prevented — the app
  // uses hide-on-close for overlay surfaces — and tearing the backdrop down
  // there would leave a hidden-then-reshown window with no glass for the rest
  // of the session. 'closed' fires after the HWND is destroyed, which is fine:
  // detach only releases COM objects and never touches the window.
  _addListener(entry, win, 'closed', () => _teardown(entry, 'closed'));

  _hookScreen();
  _hookQuit();

  _log('attached', key, res);
  return res;
}

/**
 * setMaterial(win, 'acrylic'|'none') — or an object
 * { material, hostBrush, tint } for the extended form.
 */
function setMaterial(win, material) {
  const bad = _unsupported();
  if (bad) return bad;
  const entry = _entryFor(win);
  if (!entry) return _fail('not-attached');

  const o = typeof material === 'string' ? { material } : (material || {});
  // PRESERVE the material name. This used to normalise every non-'none' name
  // to the literal 'acrylic' — which the macOS side does not recognise and
  // therefore maps to its DEFAULT, NSVisualEffectMaterialHUDWindow, the
  // darkest material there is. That silent flattening is why a caller asking
  // for 'popover' still got the black HUD pill: the name died right here,
  // one layer above the code that would have honoured it. Windows is
  // unaffected — its native side only distinguishes 'none' vs anything.
  if (o.material !== undefined) entry.materialOpts.material = o.material === 'none' ? 'none' : String(o.material);
  if (o.hostBrush !== undefined) entry.materialOpts.hostBrush = o.hostBrush !== false;
  if (o.tint !== undefined) entry.materialOpts.tint = o.tint;
  // Liquid Glass's own tint (macOS 26 trial); ignored by every other material.
  if (o.glassTint !== undefined) entry.materialOpts.glassTint = o.glassTint;

  try {
    return addon.setMaterial(entry.hwndBuf, entry.materialOpts);
  } catch (e) {
    return _fail('native-threw', { detail: e && e.message ? e.message : String(e) });
  }
}

/**
 * setShape(win, { x, y, w, h, radius }) — instant.
 * radius is a number or { tl, tr, bl, br }. Omitted w/h mean "full client
 * area", resolved natively against the live client rect. Radii clamp at
 * min(w,h)/2 exactly like CSS border-radius; the clamp ceiling is reported back.
 */
function setShape(win, shape) {
  const bad = _unsupported();
  if (bad) return bad;
  const entry = _entryFor(win);
  if (!entry) return _fail('not-attached');
  const s = shape && typeof shape === 'object' ? shape : {};
  try {
    // Remembered as written (DIPs, below); drawn at the window's own scale.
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

/**
 * setTint(win, {r,g,b,a}) — the slider's colour, painted INSIDE the glass.
 *
 * OPTIONAL BY DESIGN: deliberately absent from REQUIRED, so a prebuilt binary
 * from before the export stays valid (a REQUIRED addition marks every older
 * .node STALE and costs the whole session its glass over a tint). Callers
 * feature-detect with the return value: `unsupported-binary` means "keep the
 * CSS shade", which is exactly what that binary's windows are already doing.
 */
/** Liquid Glass exactly the shape (true) or the bled frame (false). OPTIONAL. */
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

/**
 * setEdge(win, { opacity, ms?, delayMs?, from?, easing? }) — the strip's white
 * hairline, drawn BY THE GLASS: a stroked shape bound to the Windows clip, a
 * bordered layer riding the macOS mask's own animations. It cannot trail the
 * glass the way the page's CSS line did mid-morph, because one compositor
 * draws both. `opacity` is the line's alpha (0..1); `ms` animates to it.
 *
 * OPTIONAL BY DESIGN, like setTint: a binary without it returns
 * `unsupported-binary`, and the caller keeps the CSS line it always had.
 */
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
  // The look — the two tones and the glow — numbers only; the native side
  // clamps each to its range.
  if (s.style && typeof s.style === 'object') {
    const st = {};
    for (const k of ['light', 'dark', 'glow', 'glowRadius', 'glowOffset']) {
      if (Number.isFinite(s.style[k])) st[k] = s.style[k];
    }
    out.style = st;
  }
  // The one Windows build whose glow was a DropShadow fills the glass white
  // with any glow at all (README gotcha 20). `npm start` rebuilds a stale
  // binary, but a failed rebuild keeps running the old one, so a binary that
  // does not say its glow is strokes gets none.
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

/**
 * deactivateApp() — [NSApp deactivate]: hand frontmost status back to the app
 * that was active before QuickMind, WITHOUT hiding or moving any window. Used to
 * leave the key-window state (which blanks a transparent window's content) with
 * no hide/show flicker and no main-window summon. OPTIONAL: absent from REQUIRED,
 * so an older prebuilt binary just returns unsupported-binary and the caller
 * falls back to its own hide/show.
 */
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

// ── the key-frame form's contract ───────────────────────────────────────────
//
// The native layer re-validates all of this independently (it is a public N-API
// entry point, reachable from harness/main.js), but the contract lives HERE,
// where a rejection can be rich and cheap — and where it can be unit-tested on
// a machine that will never load the .node. _validateFrames is pure and
// exported for that reason.

/** Mirrors kMaxKeyFrames in src/backdrop.cpp. Not a compositor limit — a guard
 *  against a generated array costing hundreds of InsertKeyFrame calls on the
 *  main thread. Mercury, the richest character, needs five. */
const MAX_KEY_FRAMES = 16;

// '50%', ' 42.5 % '. Mirrors ReadPct() in src/backdrop.cpp.
const PCT_RE = /^\s*(?:\d+(?:\.\d+)?|\.\d+)\s*%\s*$/;

function _absent(v) { return v === undefined || v === null; }

function _isEasingSpec(e) {
  // A string always passes: an UNRECOGNISED keyword is deliberately tolerated
  // natively (it keeps the default curve and comes back as `easingIgnored`),
  // because a typo in one key frame must not fail a 620ms morph.
  if (typeof e === 'string') return true;
  return Array.isArray(e) && e.length >= 4 && e.slice(0, 4).every((n) => Number.isFinite(n));
}

function _radiusReason(r, where) {
  // An omitted radius parses as 0 natively — square corners for one key frame,
  // i.e. a visible corner pop mid-morph. Mandatory in the frames form.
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

/**
 * Validate an ordered key-frame array. Returns null when it is usable, or a
 * human reason why it is not. PURE — exported for unit tests.
 */
function _validateFrames(frames) {
  if (!Array.isArray(frames)) return 'frames must be an array';
  // 0 frames builds an EMPTY KeyFrameAnimation; StartAnimation then throws
  // E_INVALIDARG and the native layer reports "compositor rejected the
  // animation" — a native-sounding error for a caller typo. 1 frame is the
  // existing { to } form.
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
    // THE one failure the compositor will never report. InsertKeyFrame is a
    // sorted insert keyed by normalised progress: a duplicate key silently
    // REPLACES the earlier entry, and an out-of-order key silently re-sorts.
    // Both "succeed", and a five-frame Mercury quietly animates as something
    // nobody wrote.
    if (f.at <= prev) return `${where} \`at\` (${f.at}) is not greater than the previous (${prev})`;
    prev = f.at;

    for (const k of ['x', 'y', 'w', 'h']) {
      // Absent is legal and means what it means everywhere else in this module:
      // omitted w/h = full client area, omitted x/y = 0. Present-but-NaN is not
      // — natively a NaN `w` falls through to the full-client-width default,
      // so one typo becomes a whole-window flash of acrylic at 26% progress.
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

  // Composition holds the final key frame's value for the remainder of the
  // duration, so a list ending at 0.82 "works" but rests on the overshoot
  // instead of the target — and it makes the resting shape below underivable.
  if (frames[frames.length - 1].at !== 1) {
    return 'the last frame\'s `at` must be exactly 1';
  }
  return null;
}

let _shapeApiCache = null;

/** The native spec version: 2 = the `frames` key-frame array. */
function _shapeApi() {
  if (_shapeApiCache != null) return _shapeApiCache;
  let v = 0;
  try {
    if (addon && typeof addon.shapeApiVersion === 'function') v = addon.shapeApiVersion();
  } catch { v = 0; }
  _shapeApiCache = Number.isFinite(v) ? v : 0;
  return _shapeApiCache;
}

/**
 * animateShape(win, spec) — returns IMMEDIATELY. Two accepted forms:
 *
 *   { from?, to, ms, easing? }
 *   { frames: [{ at, x?, y?, w?, h?, radius, easing? }, ...], ms, easing? }
 *
 * The animation runs on the DWM compositor thread; nothing in this process runs
 * per frame, whether it is 2 key frames or 16.
 *
 * `from` — and, equivalently, a first frame at `at: 0` — is optional and usually
 * should be omitted: with no start key frame the compositor animates from the
 * property's CURRENT value, which is what makes an interrupted morph continue
 * smoothly instead of snapping back.
 *
 * In the frames form `at` is 0..1, STRICTLY ascending, and the last one must be
 * exactly 1. `radius` is required per frame and may be a number, a
 * { tl, tr, bl, br }, or a '50%'-style string resolved natively against THAT
 * frame's own box (so 50% is a capsule at every size). `frames` wins if `to` is
 * also supplied; they are never merged.
 *
 * `easing` is a 4-number bezier array [x1,y1,x2,y2] or one of 'linear',
 * 'ease-in', 'ease-out', 'ease-in-out'. Default is cubic-bezier(.22,1,.36,1),
 * the curve the surfaces' CSS already uses. A per-frame `easing` overrides it
 * for THAT FRAME'S INBOUND SEGMENT — composition easing governs the segment
 * ENDING at its key frame, where CSS @keyframes timing governs the one
 * STARTING at it. The two are shifted by one, so a CSS twin riding the same
 * curve declares at 0% what is passed here on the frame at 0.26.
 */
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

  // Every key frame is drawn at the window's own scale (windowScale); the
  // destination is still remembered as written, in DIPs.
  const k = _scaleFor(entry);
  let resting;
  if (!_absent(spec.frames)) {
    // Belt and braces behind REQUIRED: a binary without the frames form must
    // never be handed one, because it would ignore it and full-bleed instead.
    const api = _shapeApi();
    if (api < 2) {
      return _fail('stale-binary', { note: `shapeApiVersion ${api} < 2 — rebuild native/qm-backdrop` });
    }
    const why = _validateFrames(spec.frames);
    if (why) return _fail('bad-frames', { note: why });
    payload.frames = spec.frames.map((f) => _scaleShape(f, k));   // `from`/`to` deliberately NOT forwarded
    resting = spec.frames[spec.frames.length - 1];
    // The corner clip's frames (Windows; surfaceGeometry.cornerClipFrames): one
    // per frame at the same `at`. A list that fails that is DROPPED rather than
    // failing the morph — the corner clip then rides the box's frames, which
    // is the glass as it always was.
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
    // The DESTINATION becomes the resting shape, so a resize part-way through
    // (or after) re-applies where the morph was HEADED, not where it started —
    // and in the frames form the destination is the LAST frame, not `to`.
    //
    // Copied field by field so `at`/`easing` never reach setShape: _refresh()
    // re-applies this object verbatim on every resize/DPI tick, and a shape
    // carrying animation keys is a trap for the next reader. A '50%' radius
    // survives the copy untouched and re-resolves against the new client rect,
    // which is exactly why percentages are resolved natively and not here.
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

/** detach(win) — idempotent, safe on an already-destroyed window. */
function detach(win) {
  if (!SUPPORTED_PLATFORM) return { ok: true, noop: true, platform: process.platform };
  const entry = _entryFor(win);
  if (!entry) return { ok: true, wasAttached: false };
  _teardown(entry, 'explicit');
  return { ok: true, wasAttached: true };
}

/** Release every backdrop. Called automatically on app 'will-quit'. */
function detachAll() {
  if (!SUPPORTED_PLATFORM) return { ok: true, detached: 0, noop: true };
  let n = 0;
  for (const entry of Array.from(byHwnd.values())) { _teardown(entry, 'detach-all'); n += 1; }
  byHwnd.clear();
  byWinId.clear();
  try { if (addon) addon.detachAll(); } catch { /* ignore */ }
  return { ok: true, detached: n };
}

/** Live client rect + DPI for a window, for callers that need to lay out in physical px. */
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

/**
 * Read the glass mask's LIVE on-screen shape (its presentation layer), for
 * diagnosing whether a morph actually renders the character it was handed.
 *
 * OPTIONAL and diagnostic-only, so it is NOT in REQUIRED: the Windows addon
 * does not export it, and a build that predates it must still load. Absent →
 * `{ ok:false, reason:'unsupported' }`, which the caller treats as "no probe".
 */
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

/** One-shot report worth logging at startup — it makes a silent no-op explainable. */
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

/** Liquid Glass trial diagnostic: the glass view's focus-related state. OPTIONAL. */
function glassProbe(win) {
  const bad = _unsupported();
  if (bad) return bad;
  if (!addon || typeof addon.glassProbe !== 'function') return _fail('unsupported');
  const buf = _hwndBuffer(win);
  if (!buf) return _fail('no-hwnd');
  try { return addon.glassProbe(buf); } catch (e) { return _fail('native-threw', { detail: e && e.message ? e.message : String(e) }); }
}

/** Liquid Glass trial: hold every glass view's lens layer at one opacity, across focus changes. OPTIONAL. */
function pinGlassLook(win, opacity, activeLook) {
  const bad = _unsupported();
  if (bad) return bad;
  if (!addon || typeof addon.pinGlassLook !== 'function') return _fail('unsupported');
  const buf = _hwndBuffer(win);
  if (!buf) return _fail('no-hwnd');
  try { return addon.pinGlassLook(buf, opacity, !!activeLook); } catch (e) { return _fail('native-threw', { detail: e && e.message ? e.message : String(e) }); }
}

/** Liquid Glass trial diagnostic, any window: the look pin's counters and live backdrop inputs. OPTIONAL. */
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
  // Pure, and exported for tests: on macOS/Linux/CI the .node never loads, so
  // this validator is the only part of the key-frame path that can be verified
  // before someone has a Windows box in front of them.
  _validateFrames,
  // Pure: the factor between the window's real pixels per DIP and its DPI
  // (Windows' Text size). Exported for tests and for anything else that has to
  // draw at the window's own scale.
  windowScale,
  MAX_KEY_FRAMES,
};
