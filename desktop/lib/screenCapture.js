'use strict';

// ── Cross-platform screen-context orchestration ──────────────────────────────
// This module decides WHICH platform implementation to use, then delegates:
//   • Windows extraction/capture → ./winCapture
//   • macOS extraction/capture   → ./macCapture
// Platform-neutral orchestration (screenshot+text merge, pending-context
// resolution, display formatting) lives here. The Windows-only functions are
// re-exported below so existing call sites keep importing them from here
// unchanged (Pass 2 will route callers through a façade instead).

const { screen, nativeImage } = require('electron');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const state = require('./appState');
const winCapture = require('./winCapture');
const isMac = process.platform === 'darwin';
const macCapture = isMac ? require('./macCapture') : null;

// ── Platform-agnostic primitives ─────────────────────────────────────────────
// Callers pass the RAW renderer chip specs (the context-bar selection) and get
// back results — they never branch on process.platform or know which fields a
// platform backend needs. The per-platform "spec shaping" lives here.

/**
 * Shape raw chip specs for TEXT extraction (read each selected tab/window).
 *   Windows → { hwnd, tabTitle, displayName }   (drop the null 0 handle)
 *   macOS   → { appName, tabTitle, displayName }
 */
function _textSpecs(rawSpecs) {
  // Display selections are whole-monitor screenshots — never text-extracted.
  const specs = (rawSpecs || []).filter(a => !a.isDisplay);
  if (isMac) {
    return specs
      .filter(a => a.appName)
      .map(a => ({ appName: a.appName, tabTitle: a.tabTitle || '', displayName: a.displayName, url: a.url || null }));
  }
  return specs
    .filter(a => a.hwnd && a.hwnd !== '0')
    .map(a => ({ hwnd: a.hwnd, tabTitle: a.tabTitle || '', displayName: a.displayName, url: a.url || null }));
}

/**
 * Shape raw chip specs for WINDOW SCREENSHOTS. Browser tabs are excluded on both
 * platforms — screenshotting a tab means switching to it, which hijacks the
 * browser. Windows omits tabTitle so the capture never calls activateTab; macOS
 * keeps it for window-title matching.
 */
function _screenshotSpecs(rawSpecs) {
  // Exclude browser tabs (would hijack the browser) and displays (captured via
  // captureDisplays as full-monitor regions, not window screenshots).
  const specs = (rawSpecs || []).filter(a => !a.isBrowserTab && !a.isDisplay);
  if (isMac) {
    return specs
      .filter(a => a.appName)
      .map(a => ({ appName: a.appName, tabTitle: a.tabTitle || '', displayName: a.displayName }));
  }
  return specs
    .filter(a => a.hwnd && a.hwnd !== '0')
    .map(a => ({ hwnd: a.hwnd, displayName: a.displayName }));
}

/**
 * Extract readable text from the selected apps/tabs (UIAutomation on Windows,
 * Accessibility/browser-tab reads on macOS).
 * @param {Array} rawSpecs  renderer chip specs (focused + pinned)
 * @returns {Promise<{ text: string|null, failedSpecs: Array }>}
 */
function extractText(rawSpecs) {
  const specs = _textSpecs(rawSpecs);
  if (specs.length === 0) return Promise.resolve({ text: null, failedSpecs: [] });
  return isMac ? macCapture.extractTextMac(specs) : winCapture.extractAccessibleText(specs);
}

/**
 * Screenshot the selected non-browser windows, stitched into one image.
 * @param {Array} rawSpecs  renderer chip specs
 * @returns {Promise<{ imageBuffer: Buffer, mimeType: string }|null>}
 */
function captureWindows(rawSpecs) {
  const specs = _screenshotSpecs(rawSpecs);
  if (specs.length === 0) return Promise.resolve(null);
  return isMac ? macCapture.captureWindowsMac(specs) : winCapture.captureAppWindowsByHwnds(specs);
}

/**
 * Capture each SELECTED DISPLAY as a full-monitor screenshot. Displays are
 * inherently visual, so each is returned as its own image (not stitched).
 * @param {Array} rawSpecs  chip specs; only those with isDisplay+bounds are used
 * @returns {Promise<Array<{ imageBuffer: Buffer, mimeType: string, displayName: string }>>}
 */
async function captureDisplays(rawSpecs) {
  const specs = (rawSpecs || []).filter(a => a && a.isDisplay && a.bounds);
  const out = [];
  for (const d of specs) {
    try {
      const b = d.bounds;
      const cap = isMac
        ? await macCapture.captureRegion(b.x, b.y, b.width, b.height)
        : await winCapture.captureRegion(b.x, b.y, b.width, b.height);
      if (cap && cap.buffer) {
        const jpg = _toContextJpeg(cap.buffer);
        out.push({ imageBuffer: jpg || cap.buffer, mimeType: jpg ? 'image/jpeg' : cap.mimeType, displayName: d.displayName || 'Display' });
      }
    } catch (e) { console.error('[captureDisplays]', d.displayName, e?.message); }
  }
  return out;
}

// A WHOLE-DISPLAY grab paints whatever is on screen — QuickMind's own
// always-on-top windows (the pill, the strip, the Quick Dot) included. This is
// the last-resort capture (the window's own image could not be had), so for
// that grab those windows are kept OUT of it:
//   · Windows: content protection (WDA_EXCLUDEFROMCAPTURE) — the window stays
//     on screen for the user and is simply absent from the capture. Nothing
//     visible changes, the acrylic glass is untouched, and the helper's one-off
//     `caps` probe is resolved BEFORE, so the exclusion spans only the grab.
//   · macOS: a short transparency (setContentProtection's NSWindowSharingNone
//     is not honoured by every capture path on recent macOS). Restored only if
//     the opacity is still the 0 we set — a fade that ran meanwhile (the Quick
//     Dot animates its own opacity) keeps its value.
async function _withOwnOverlaysHidden(fn) {
  const touched = [];
  try {
    if (process.platform === 'win32') {
      try { await winCapture._helperTakesPhysical(require('./uiaHelper')); } catch {}
    }
    const { BrowserWindow } = require('electron');
    for (const w of BrowserWindow.getAllWindows()) {
      try {
        if (w.isDestroyed() || !w.isVisible() || !w.isAlwaysOnTop()) continue;
        if (process.platform === 'win32') {
          w.setContentProtection(true);
          touched.push([w, null]);
        } else {
          const op = w.getOpacity();
          if (op <= 0) continue;
          w.setOpacity(0);
          touched.push([w, op]);
        }
      } catch {}
    }
    if (touched.length) await new Promise(r => setTimeout(r, 60)); // a compositor frame or two
  } catch {}
  try { return await fn(); }
  finally {
    for (const [w, op] of touched) {
      try {
        if (w.isDestroyed()) continue;
        if (op === null) w.setContentProtection(false);
        else if (w.getOpacity() === 0) w.setOpacity(op);
      } catch {}
    }
  }
}

async function captureActiveWindowScreenshot() {
  return _withOwnOverlaysHidden(_captureActiveDisplay);
}

async function _captureActiveDisplay() {
  // ── Windows ────────────────────────────────────────────────────────────────
  if (process.platform === "win32") {
    return winCapture.captureScreenshot();
  }

  // ── macOS ──────────────────────────────────────────────────────────────────
  if (process.platform === "darwin") {
    const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const tmpImg = path.join(os.tmpdir(), `qm_active_${uid}.png`);

    const cursorPoint = state.lastExternalCursorPoint || screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursorPoint);
    const { x, y, width: dw, height: dh } = display.bounds;
    const region = `${x},${y},${dw},${dh}`;

    await new Promise((resolve, reject) => {
      exec(`screencapture -R "${region}" -x "${tmpImg}"`, { timeout: 6_000 }, (err) => {
        if (err) return reject(err);
        resolve();
      });
    });

    if (!fs.existsSync(tmpImg)) {
      throw new Error("macOS screencapture produced no output file — Screen Recording permission may be missing.");
    }

    const buffer = fs.readFileSync(tmpImg);
    try { fs.unlinkSync(tmpImg); } catch {}
    return { buffer, mimeType: "image/png" };
  }

  throw new Error(`Screen context capture is not supported on platform: ${process.platform}`);
}


// ── Focus framing ───────────────────────────────────────────────────────────
// Prepend a "[Focused app: <name> — <window title>]" line to extracted screen
// text so the model is explicitly told which app the user is looking at (mirrors
// how Highlight frames its prompt). Pure metadata we already track in
// recentApps[0] — no extra capture, no native calls.
const _FOCUS_SELF_RE = require('./ownApp').anyRe();   // a company's app's name too (ADR 0037)
// `app` names the window that was ACTUALLY read ({ name, displayName, exePath }).
// Omitted → recentApps[0], the focus poller's newest entry — right for string
// contexts with no capture behind them, but the poller can lag an app switch by
// a second (Mac polls ~1.1 s), so a capture that knows which app it read passes
// that app and the label cannot name a different one.
function focusHeader(app) {
  try {
    const a = app === undefined ? require('./screenRef').currentFgApp(state.recentApps, state.currentFocusedExe) : app;
    if (!a) return '';
    const name = (a.name || '').trim();
    if (!name || _FOCUS_SELF_RE.test(name) || _FOCUS_SELF_RE.test(a.exePath || '')) return '';
    // The TITLE is a hint, not an identity. It comes from recentApps[0] — the
    // focus poller — which can lag a fast tab switch, and a browser tab's title
    // is a poor identity anyway (a ChatGPT chat titled "Document Dictation Bug"
    // reads like a Google Doc). The server prompt is told to treat it as a
    // possibly-stale label and to read WHICH app/site it is from the captured
    // page content itself (issue 2). Kept because for a real document it IS the
    // filename, which is genuinely useful when it is accurate.
    const title = (a.displayName && a.displayName.trim() && a.displayName.trim() !== name) ? a.displayName.trim() : '';
    const label = title ? `${name} — ${title}` : name;
    return `[Focused app: ${label}]`;
  } catch { return ''; }
}
// Prepend the focus header to a screen-text string (idempotent; strings only).
function withFocusHeader(text, app) {
  if (!text || typeof text !== 'string') return text;
  if (text.startsWith('[Focused app:')) return text;
  const h = focusHeader(app);
  return h ? `${h}\n\n${text}` : text;
}

// Returns display text from a screen-context value (string or image capture object).
// Image captures return "" — the AI uses the image directly; nothing meaningful to show as text.
function screenContextDisplay(sc) {
  if (!sc) return "";
  if (typeof sc === "string") return sc;
  return "";
}

// Resize a raw image buffer to <=1280px-wide JPEG (q85). Returns null on failure.
function _toContextJpeg(buffer) {
  try {
    const ni = nativeImage.createFromBuffer(buffer);
    if (!ni || ni.isEmpty()) return null;
    const { width } = ni.getSize();
    const resized = width > 1280 ? ni.resize({ width: 1280, quality: "best" }) : ni;
    return resized.toJPEG(85);
  } catch { return null; }
}

// Smaller than any real window's content (a minimised window's caption sliver).
function _tooSmallCapture(buffer) {
  try {
    const ni = nativeImage.createFromBuffer(buffer);
    if (!ni || ni.isEmpty()) return false;
    const { width, height } = ni.getSize();
    return width < 200 || height < 100;
  } catch { return false; }
}

// A capture that "succeeded" can still be a black/near-uniform frame:
// PrintWindow can't read fullscreen-exclusive DirectX/Vulkan swap chains, and
// DRM video is blacked by design. Sample the decoded bitmap — if the sampled
// pixels barely deviate from their mean, the frame carries no information and
// the caller should fall back (display capture → honest failure marker)
// instead of sending the model a black rectangle to hallucinate about.
function _isBlankCapture(buffer) {
  try {
    const ni = nativeImage.createFromBuffer(buffer);
    if (!ni || ni.isEmpty()) return true;
    const { width, height } = ni.getSize();
    if (!width || !height) return true;
    const bmp = ni.toBitmap(); // BGRA
    const pixels = width * height;
    const stride = Math.max(1, Math.floor(pixels / 400)); // ~400 samples
    let n = 0, mB = 0, mG = 0, mR = 0;
    for (let p = 0; p < pixels; p += stride) { const i = p * 4; mB += bmp[i]; mG += bmp[i + 1]; mR += bmp[i + 2]; n++; }
    mB /= n; mG /= n; mR /= n;
    let dev = 0;
    for (let p = 0; p < pixels; p += stride) { const i = p * 4; dev += Math.abs(bmp[i] - mB) + Math.abs(bmp[i + 1] - mG) + Math.abs(bmp[i + 2] - mR); }
    return (dev / n) < 6; // mean abs deviation summed over 3 channels
  } catch { return false; } // decode hiccup — don't misclassify a real frame
}

/**
 * Capture context from the FOCUSED window at hotkey-press time. TEXT-FIRST: read
 * the focused window's text and only fall back to a screenshot when there's no
 * usable text — and that screenshot is of the FOCUSED WINDOW, not the whole
 * monitor. Returns { text? , imageBuffer?, mimeType? } (one or the other).
 */
// Is this native window handle one of OUR OWN BrowserWindows? Screen context
// must never be QuickMind describing itself — asking "what am I looking at?"
// from inside the strip/overlay means the user wants what's BEHIND the app.
// Compared on the low 32 bits: window handles are 32-bit values, but koffi's
// intptr is SIGNED (a handle with bit 31 set arrives sign-extended / negative)
// while Electron's handle buffer is read UNSIGNED — the same window then failed
// to match, and QuickMind captured itself.
function _hwnd32(v) {
  try { return BigInt.asUintN(32, typeof v === 'bigint' ? v : BigInt(String(v).trim())); } catch { return null; }
}
function _isOwnWindowHandle(h) {
  if (!h) return false;
  try {
    const { BrowserWindow } = require('electron');
    const target = _hwnd32(h);
    if (target === null) return false;
    for (const w of BrowserWindow.getAllWindows()) {
      try {
        const buf = w.getNativeWindowHandle();
        const own = buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
        if (_hwnd32(own) === target) return true;
      } catch {}
    }
  } catch {}
  return false;
}

async function captureScreenContextFromActiveWindow() {
  // ── Windows: UIA text on the foreground window → PrintWindow of just that window
  if (process.platform === "win32") {
    let fg = 0;
    try { fg = require('./winFocus').getForegroundWindow(); } catch {}
    // Self-exclusion: when a QuickMind window is foreground (typed into the
    // strip / overlay chat), retarget to the last NON-QuickMind focused window
    // (captureTarget.js).
    //
    // WHEN THERE IS NO WINDOW TO READ: the display fallback is allowed only when
    // QuickMind was NOT what was in front. A foreground handle of 0 (Windows
    // reports none mid-switch, on the lock screen, over UAC) means "unknown",
    // and the display under the cursor is the honest best guess — this used to
    // be skipped entirely while the comment here promised it. But when QuickMind
    // IS in front and no earlier app is known, the display under the cursor is
    // mostly QuickMind, and screen context must never be QuickMind describing
    // itself — so that case stays empty and the caller says the screen could
    // not be captured (macOS makes the same choice).
    let selfFront = false;
    // A foreground handle of 0 while one of OUR windows has focus is not
    // "unknown" — it is the native lookup failing (winFocus returns 0 when its
    // library cannot load) with QuickMind in front. Treat it as QuickMind, and
    // retarget like any other QuickMind-in-front case.
    if (!fg) {
      try { if (require('electron').BrowserWindow.getFocusedWindow()) selfFront = true; } catch {}
    }
    if ((fg && _isOwnWindowHandle(fg)) || (!fg && selfFront)) {
      selfFront = true;
      // The recorded last app, or — when the strip was already open and the user
      // just clicked into it — the focus tracker's CURRENT app first (a
      // revisited browser tab is not moved to the head of recentApps), then
      // the rest of its list.
      const { pickRetargetHwnd } = require('./captureTarget');
      const _cur = require('./screenRef').currentFgApp(state.recentApps, state.currentFocusedExe);
      const _ordered = _cur ? [_cur, ...(state.recentApps || []).filter(a => a !== _cur)] : state.recentApps;
      // state.lastFocusedApp is recorded only on a hotkey / strip expand, so in
      // the overlay it can be an app from much earlier (Slack, while the user is
      // now in Chrome). The tracker's current app is live — it goes first.
      // …unless the hotkey recorded an app AFTER the tracker's last switch: the
      // tracker ignores some apps (File Explorer, UWP), and then the hotkey's
      // record is the only one that knows where the user was
      // (screenRef.newerRetargetSource).
      const _lf = (state.lastFocusedApp && state.lastFocusedApp.platform === 'win32') ? state.lastFocusedApp : null;
      const _src = require('./screenRef').newerRetargetSource({
        hasLast: !!(_lf && _lf.hwnd), lastAt: _lf && _lf.at,
        hasCurrent: !!(_cur && _cur.hwnd), currentAt: state.currentFocusedAt,
      });
      const _lastFocused = _src === 'current' ? { platform: 'win32', hwnd: String(_cur.hwnd) } : state.lastFocusedApp;
      const retarget = pickRetargetHwnd({ lastFocusedApp: _lastFocused, recentApps: _ordered, isOwn: _isOwnWindowHandle });
      console.log(`[QM capture] foreground is QuickMind itself — retargeting to last app hwnd=${retarget || 'none'}`);
      fg = retarget;
    }
    return captureScreenContextForHwnd(fg, { allowDisplayFallback: !selfFront });
  }
  return _captureScreenContextMacLinux();
}

// A hwnd is a browser window when the tab poller has cached tabs for it, or the
// focus tracker created a browser chip (those carry tabTitle) for it.
function _isBrowserHwnd(hwnd) {
  try {
    const h = String(hwnd);
    if (state._tabCache && state._tabCache[`tabs_${h}`]) return true;
    const a = (state.recentApps || []).find(x => String(x.hwnd) === h);
    return !!(a && a.tabTitle);
  } catch { return false; }
}

/**
 * Windows: capture context for a SPECIFIC window handle — the exact same
 * text-first / focused-window-screenshot logic as the active-window capture.
 * Used by the overlay chat, where the overlay itself is the foreground window
 * and the real target is the last-focused app's hwnd.
 */
async function captureScreenContextForHwnd(fg, { allowDisplayFallback = false } = {}) {
  const result = {};
  const hwnd = fg ? String(fg) : '';
  let text = null;
  // WHICH window this is, from the window itself. The focus poller's recentApps
  // can lag a tab switch, and its stale tab title used to drive the Gmail
  // subject search — paired with the LIVE address bar, that fetched the thread
  // the user had just left. The window's own title right now is its active tab.
  const _app = hwnd ? (state.recentApps || []).find(a => String(a.hwnd) === hwnd) || null : null;
  let _liveTitle = null;
  if (hwnd && hwnd !== '0') {
    try { _liveTitle = winCapture.getActiveTabTitle(hwnd); } catch {}
  }
  // The header names the window that was read, never recentApps[0] by default
  // (the overlay targets a remembered hwnd, the retarget may pick an older app).
  const _hdrApp = _app
    ? { ..._app, displayName: _liveTitle || _app.displayName }
    : (_liveTitle ? { name: _liveTitle, displayName: '' } : null);
  // Browser windows first get the URL-based rich extractor (pdfExtract): a PDF
  // tab is parsed in full with pdf-parse and a Gmail tab is fetched as a real
  // thread. Chrome's PDF viewer exposes almost nothing to UIA TextPattern, so
  // without this a focused PDF fell through to thin toolbar text or a
  // screenshot. Regular pages return null here and use UIA as before.
  // The tab poller's cached address for THIS tab (exact title), so the Gmail
  // rule still knows it is a thread when the live address-bar read comes back
  // empty, and an editor is known by its address in any language.
  let _cachedUrl = null;
  try {
    const _c = state._tabCache && state._tabCache[`tabs_${hwnd}`];
    const _hit = _liveTitle && _c && Array.isArray(_c.data) ? _c.data.find(t => t && t.title === _liveTitle && t.url) : null;
    if (_hit) _cachedUrl = _hit.url;
  } catch { /* no cached address: the title decides */ }
  if (hwnd && hwnd !== '0' && _isBrowserHwnd(hwnd)) {
    try {
      const rich = await require('./pdfExtract').tryExtractFromBrowser({
        hwnd, tabTitle: _liveTitle || '', url: _cachedUrl,
      });
      if (rich) text = rich;
    } catch {}
  }
  if (!text && hwnd && hwnd !== '0') {
    try {
      const r = await winCapture.extractAccessibleText([{ hwnd, tabTitle: '', displayName: '' }]);
      if (r && typeof r.text === 'string' && r.text.trim()) text = r.text.trim();
    } catch {}
  }
  // One of Google's editors (lib/canvasEditor.js): UIAutomation reads the page
  // around the canvas (menus, toolbar, sheet tab names), never the content, at
  // a length that passes as text. Say so, and take the picture anyway.
  const _editor = require('./canvasEditor').canvasEditorKind(_cachedUrl, _liveTitle || (_app && _app.displayName));
  if (_editor && text) text = `${text}\n\n${require('./canvasEditor').pageOnlyNote(_editor)}`;
  if (text) result.text = withFocusHeader(text, _hdrApp);
  // Only screenshot when text is missing/too thin, or an editor's — and only
  // that window. No window at all: the display, but only when the caller
  // allows it (see captureScreenContextFromActiveWindow — never when QuickMind
  // is in front).
  let _imgSource = '';
  if ((!text || text.length < 200) && !fg && allowDisplayFallback) {
    try {
      const cap = await captureActiveWindowScreenshot();
      const jpg = cap && cap.buffer ? _toContextJpeg(cap.buffer) : null;
      if (jpg && !_isBlankCapture(jpg)) {
        result.imageBuffer = jpg; result.mimeType = 'image/jpeg'; _imgSource = 'display screenshot (no foreground window)';
      }
    } catch (e) { console.log('[QM capture] display fallback failed:', e?.message); }
  }
  if ((!text || text.length < 200 || _editor) && fg) {
    try {
      const b64 = await winCapture._printWindowFull(fg);
      // A MINIMISED window renders as its parked caption (~160×28) — not blank,
      // so it used to go out as "the screen". Anything that small is not a
      // window's content; drop it (the caller then falls back or says why).
      const _raw = b64 ? Buffer.from(b64, 'base64') : null;
      if (_raw && _tooSmallCapture(_raw)) console.log('[QM capture] window capture is a sliver (minimised?) — discarding');
      let jpg = (_raw && !_tooSmallCapture(_raw)) ? _toContextJpeg(_raw) : null;
      if (jpg && _isBlankCapture(jpg)) {
        console.log('[QM capture] PrintWindow frame is blank (fullscreen-exclusive/DRM?) — discarding');
        jpg = null;
      }
      if (jpg) { result.imageBuffer = jpg; result.mimeType = 'image/jpeg'; _imgSource = 'window screenshot'; }
    } catch {}
    // Window capture failed or came back blank — grab the whole display instead.
    // GDI screen capture reads the composited desktop, which picks up most
    // fullscreen games (Windows' fullscreen optimizations composite them even
    // when PrintWindow's per-window surface is empty). True exclusive mode and
    // DRM still yield a blank frame — detected and dropped, so the caller can
    // tell the model honestly that the screen isn't capturable.
    // Only when the caller allows a display grab: with QuickMind in front (the
    // overlay's remembered target, a retarget) the display under the cursor is
    // mostly QuickMind, and a blank/minimised target must not turn into a
    // picture of ourselves.
    if (!result.imageBuffer && allowDisplayFallback) {
      try {
        const cap = await captureActiveWindowScreenshot();
        const jpg = cap && cap.buffer ? _toContextJpeg(cap.buffer) : null;
        if (jpg && !_isBlankCapture(jpg)) {
          result.imageBuffer = jpg; result.mimeType = 'image/jpeg'; _imgSource = 'display screenshot (window capture blank)';
        } else if (jpg) {
          console.log('[QM capture] display frame is blank too — no usable capture');
        }
      } catch (e) { console.log('[QM capture] display fallback failed:', e?.message); }
    }
  }
  console.log(`[QM capture] hwnd=${hwnd || '?'} → ${text ? `text ${text.length} chars` : 'no text'}${_editor ? ` (Google ${_editor}: the page around it)` : ''}${_imgSource ? ' + ' + _imgSource : ''}`);
  return result;
}

async function _captureScreenContextMacLinux() {
  const result = {};

  // ── macOS: frontmost-app text (AX tree / browser page) first
  if (process.platform === "darwin") {
    let text = null;
    let shallow = false;   // text was read but the page body was not (see #10 below)
    const mc = macCapture;
    const OWN = require('./ownApp').exactRe();
    let front = null;
    try { front = mc.getFrontmostAppMac ? await mc.getFrontmostAppMac().catch(() => null) : null; } catch {}
    front = front ? front.trim() : null;
    // Self-exclusion (same rule as Windows): if QuickMind is frontmost, the
    // frontmost-based reads below would describe our own UI. Retarget to the
    // last non-QuickMind app by name: its text (AX works without focus) and,
    // when that text is thin, a screenshot of THAT app's own front window —
    // never the display, which would be a picture of ourselves.
    // The frontmost lookup can fail (a timeout, or System Events Automation
    // denied — then it fails every time). With one of OUR windows focused that
    // is still QuickMind in front: never fall through to a display screenshot,
    // which would be a picture of ourselves (Windows makes the same check).
    let _selfFront = !!(front && OWN.test(front));
    if (!front) {
      try { if (require('electron').BrowserWindow.getFocusedWindow()) _selfFront = true; } catch {}
    }
    if (_selfFront) {
      try {
        // The app to read is the focus tracker's CURRENT app — live, and never
        // us (QuickMind is excluded from it). state.lastFocusedApp is only
        // recorded on a hotkey / strip expand, so from the overlay it can be an
        // app the user left long ago; it is the fallback, not the first choice.
        // Whichever was recorded more recently wins (screenRef.newerRetargetSource):
        // the tracker ignores some system apps, and then the hotkey's record is
        // the only one that knows where the user was.
        const ra = require('./screenRef').currentFgApp(state.recentApps, state.currentFocusedExe);
        const raApp = (ra && ra.appName && !OWN.test(ra.appName)) ? ra.appName : null;
        const lfRec = (state.lastFocusedApp && state.lastFocusedApp.platform === 'darwin') ? state.lastFocusedApp : null;
        const lfApp = (lfRec && lfRec.app && !OWN.test(lfRec.app)) ? lfRec.app : null;
        const _src = require('./screenRef').newerRetargetSource({
          hasLast: !!lfApp, lastAt: lfRec && lfRec.at, hasCurrent: !!raApp, currentAt: state.currentFocusedAt,
        });
        let prevApp = _src === 'last' ? lfApp : _src === 'current' ? raApp : null;
        console.log(`[QM capture mac] ${front ? 'frontmost is QuickMind' : 'frontmost unknown, QuickMind focused'} — retargeting to "${prevApp || 'none'}"`);
        if (prevApp && !OWN.test(prevApp)) {
          // Label with the app actually read — recentApps[0] only when it IS that app.
          const hdrApp = (ra && ra.appName === prevApp) ? ra : { name: prevApp, displayName: '' };
          let rShallow = false;
          try {
            const r = await mc.extractTextMac([{ appName: prevApp }]);
            if (r && r.text && r.text.trim()) { result.text = withFocusHeader(r.text.trim(), hdrApp); }
            rShallow = !!(r && Array.isArray(r.failedSpecs) && r.failedSpecs.length > 0);
          } catch {}
          // THE OVERLAY COULD NEVER SEE A PICTURE. This used to return here,
          // text or nothing, so Figma / a photo / a chart / a video asked about
          // from the main window always came back "screen unavailable" — while
          // Windows screenshots the retargeted window. Same rule as every other
          // path: thin or shallow text → also send that app's window.
          const _t = result.text || '';
          if (!_t || _t.length < 200 || rShallow) {
            try {
              const shot = await mc.captureAppFrontWindowMac(prevApp);
              if (shot && shot.imageBuffer && !_isBlankCapture(shot.imageBuffer)) {
                result.imageBuffer = shot.imageBuffer; result.mimeType = shot.mimeType || 'image/jpeg';
              }
            } catch {}
          }
        }
      } catch {}
      return result; // never fall through to a self-screenshot
    }
    // WHAT IS IN FRONT, FROM THE OS. These reads used to key off recentApps[0],
    // which the focus poller refreshes about once a second — press the hotkey
    // right after leaving a Chrome PDF for Notes and the PDF went out, labelled
    // Chrome. The frontmost app was already read above; use it, and the focused
    // window's live title for which tab (and for the header).
    const ra0 = require('./screenRef').currentFgApp(state.recentApps, state.currentFocusedExe);
    const appNow = front || (ra0 && ra0.appName) || null;
    const isBrowserNow = !!appNow && (appNow === 'Safari' || (mc.CHROME_FAMILY && mc.CHROME_FAMILY.has(appNow)));
    let focusedTitle = null;
    if (front && isBrowserNow) {
      try { focusedTitle = await mc.getFocusedWindowTitleMac(); } catch {}
    }
    const hdrApp = !front ? undefined
      : (ra0 && ra0.appName === front)
        ? { ...ra0, displayName: focusedTitle || ra0.displayName }
        : { name: front, displayName: focusedTitle || '' };
    // Same browser rich-extractor priority as the Windows path: a frontmost
    // PDF/Gmail tab is parsed/fetched in full. Non-browser apps and regular
    // pages return null and fall through to the AX tree read. The focused
    // title tells it WHICH tab, so a different active tab cannot answer.
    if (isBrowserNow) {
      try {
        const tabTitle = front
          ? (mc.usableFocusedTitle(focusedTitle) || '')
          : ((ra0 && (ra0.tabTitle || ra0.displayName)) || '');
        const rich = await require('./pdfExtract').tryExtractFromBrowser({ appName: appNow, tabTitle });
        if (rich) text = rich;
      } catch {}
    }
    try {
      if (!text) {
        // SHORT PAGES COUNT. captureFrontmostTextMac dropped anything under a
        // 150-char body — a login screen, a 404, a one-line note, and the
        // "page text could not be read" note Google Docs relies on. Take what
        // was read, and mark it shallow so the screenshot below still runs.
        const r = await mc.captureFrontmostContextMac(require('./contextBudget').SCREEN_TEXT_MAX, front
          ? { appName: front, focusedTitle: isBrowserNow ? focusedTitle : undefined }
          : {}).catch(() => null);
        if (r && r.text && r.text.trim()) {
          text = r.text.trim();
          shallow = !r.hasBody;
        }
      }
    } catch {}
    if (text) result.text = withFocusHeader(text, hdrApp);
    // No usable text → screenshot the FOCUSED WINDOW; fall back to the display
    // under the cursor if the window frame can't be resolved OR comes back
    // blank (DRM video; a window capture hiccup). Blank display frames are
    // dropped too, so the caller can tell the model the screen isn't
    // capturable instead of handing it a black rectangle.
    if (!text || text.length < 200 || shallow) {
      try {
        let cap = await macCapture.captureFocusedWindowMac(front || null).catch(() => null);
        if (cap && cap.buffer && _isBlankCapture(cap.buffer)) {
          console.log('[QM capture mac] focused-window frame is blank — falling back to display capture');
          cap = null;
        }
        if (!cap || !cap.buffer) {
          cap = await captureActiveWindowScreenshot().catch(() => null);
          if (cap && cap.buffer && _isBlankCapture(cap.buffer)) {
            console.log('[QM capture mac] display frame is blank too — no usable capture');
            cap = null;
          }
        }
        if (cap && cap.buffer) {
          const jpg = _toContextJpeg(cap.buffer);
          result.imageBuffer = jpg || cap.buffer;
          result.mimeType = jpg ? 'image/jpeg' : (cap.mimeType || 'image/png');
        }
      } catch {}
    }
    return result;
  }

  return result;
}

/**
 * Merge explicit context from the renderer with the in-flight global-shortcut capture,
 * then clear pending state. Updates `lastScreenContext` when the result is non-empty.
 * @param {string} [extra] — e.g. pill payload `screenContext` (or legacy `highlightedText` passed in by caller)
 */
async function resolveScreenContextForWorkspace(extra = "") {
  let sc =
    (typeof extra === "string" ? extra : "") ||
    state.pendingScreenContext ||
    "";
  if (!sc && state.pendingScreenContextPromise) {
    try {
      sc = await state.pendingScreenContextPromise;
    } catch {
      /* ignore */
    }
  }
  state.pendingScreenContextPromise = null;
  state.pendingScreenContext = "";
  // Screen Context OFF: a screen CAPTURE (object) from the hotkey pre-warm is
  // neither returned nor kept in memory. A string is the user's own highlighted
  // text — an explicit selection — and passes.
  if (sc && typeof sc === "object" && state.screenContextEnabled === false) sc = "";
  // Frame string contexts with the focused-app header (selected-app/typed/voice
  // text paths). Image-capture objects carry their own .text header already.
  if (typeof sc === "string" && sc) sc = withFocusHeader(sc);
  if (sc) {
    if (typeof sc === "string") {
      state.lastScreenContext = sc;
    } else {
      // Image capture object { imageBuffer, mimeType }
      state.lastScreenCapture = sc;
      state.lastScreenContext = "[Screen captured]";
    }
  }
  return sc || null;
}

module.exports = {
  // QuickMind Assistant's looks (ADR 0025) leave QuickMind's own floating
  // windows out of the picture the same way the display fallback does.
  withOwnOverlaysHidden: _withOwnOverlaysHidden,
  captureActiveWindowScreenshot,
  captureScreenContextFromActiveWindow,
  captureScreenContextForHwnd,
  screenContextDisplay,
  resolveScreenContextForWorkspace,
  // Platform-agnostic primitives — callers pass raw chip specs, no OS branching.
  extractText,
  captureWindows,
  captureDisplays,
  // Windows-only — re-exported from ./winCapture so existing call sites keep
  // importing them from screenCapture.js unchanged.
  captureAppWindowsByHwnds: winCapture.captureAppWindowsByHwnds,
  extractAccessibleText:    winCapture.extractAccessibleText,
  captureWindowBottomBase64: winCapture.captureWindowBottomBase64,
};
