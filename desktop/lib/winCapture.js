'use strict';

// ── Windows screen-context capture & text extraction ──────────────────────────
// All Windows-only capture/extraction lives here: GDI/PrintWindow screenshots,
// UIAutomation text extraction, and browser-tab activation. The macOS
// equivalents live in macCapture.js. The cross-platform orchestration that
// decides which platform to call lives in screenCapture.js.
//
// This module was split out of screenCapture.js verbatim — no logic changes.

const { screen, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const state = require('./appState');
const { getVisibleWindows } = require('./winEnum');

// ── DIP → physical pixels for the helper's screen capture ───────────────────
// Electron's display bounds are DIPs; on a 125–150% display the physical
// region is larger. The rebuilt helper is DPI aware inside its capture commands
// and reads capture-screen coordinates as PHYSICAL pixels; an older helper is
// not, and must keep getting DIPs. Ask it once (`caps`) and convert only when it
// says "dpi-capture" — the app and a not-yet-rebuilt helper never disagree.
let _helperDpiCapture = null;   // null = not asked yet
async function _helperTakesPhysical(_uia) {
  if (_helperDpiCapture !== null) return _helperDpiCapture;
  // Cache only a real answer. A null (the helper timed out on a cold start,
  // an antivirus scan delayed it) is NOT "no": caching it would send DIPs to a
  // DPI-aware helper for the rest of the session — a cropped capture. Ask again
  // next time instead.
  let out = null;
  try { out = await _uia.run('caps', [], { timeout: 3000, maxBuffer: 1024 }); } catch { out = null; }
  if (out === null || out === undefined) return false;
  _helperDpiCapture = /(^|\n)dpi-capture(\n|$)/.test(String(out));
  return _helperDpiCapture;
}
function _toPhysicalRect(r) {
  try {
    if (typeof screen.dipToScreenRect === 'function') {
      const p = screen.dipToScreenRect(null, { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) });
      if (p && p.width > 0 && p.height > 0) return p;
    }
  } catch {}
  return r;
}
async function _captureRect(_uia, r) {
  return (await _helperTakesPhysical(_uia)) ? _toPhysicalRect(r) : r;
}

/**
 * Capture the display under the cursor as a PNG via GDI CopyFromScreen.
 * Signed native helper first (no powershell.exe → not EDR-flagged); PowerShell
 * CopyFromScreen as fallback. Returns { buffer, mimeType }.
 */
async function captureScreenshot() {
  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;

  // Use the cursor position to determine which monitor to capture.
  // At hotkey-press time the cursor is on the user's working screen.
  // For on-demand captures we use lastExternalCursorPoint (last position not on the strip).
  const cursorPoint = state.lastExternalCursorPoint || screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursorPoint);
  const { x: dx, y: dy, width: dw, height: dh } = display.bounds;

  const tmpPath = path.join(os.tmpdir(), `qm_active_${uid}.png`);

  // GDI CopyFromScreen — NOT desktopCapturer. desktopCapturer.getSources({screen})
  // initializes Windows.Graphics.Capture in the GPU compositor, which stalls the
  // ENTIRE desktop for a beat on command-mode trigger (same reason window capture
  // already avoids it). GDI BitBlt has no such cost. Signed helper first (no
  // powershell.exe → not EDR-flagged); PowerShell CopyFromScreen as fallback.
  const _uia = require('./uiaHelper');
  if (_uia.available()) {
    try {
      const pr = await _captureRect(_uia, { x: dx, y: dy, width: dw, height: dh });
      await _uia.run('capture-screen', [String(Math.round(pr.x)), String(Math.round(pr.y)), String(Math.round(pr.width)), String(Math.round(pr.height)), tmpPath], { timeout: 8000, maxBuffer: 1024 });
      if (fs.existsSync(tmpPath)) {
        const buffer = fs.readFileSync(tmpPath);
        try { fs.unlinkSync(tmpPath); } catch {}
        return { buffer, mimeType: "image/png" };
      }
    } catch (e) { console.error('[capture] helper capture-screen failed:', e.message); }
    try { fs.unlinkSync(tmpPath); } catch {}
  }

  // No PowerShell fallback — helper-only (EDR safety). Caller catches this.
  throw new Error('capture-screen: native helper unavailable');
}

/**
 * Capture an arbitrary screen rectangle (used for whole-display capture). Same
 * GDI-helper path as captureScreenshot, but with explicit bounds.
 * @returns {Promise<{ buffer: Buffer, mimeType: string }>}
 */
async function captureRegion(x, y, w, h) {
  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const tmpPath = path.join(os.tmpdir(), `qm_region_${uid}.png`);
  const _uia = require('./uiaHelper');
  if (_uia.available()) {
    try {
      const pr = await _captureRect(_uia, { x, y, width: w, height: h });
      await _uia.run('capture-screen',
        [String(Math.round(pr.x)), String(Math.round(pr.y)), String(Math.round(pr.width)), String(Math.round(pr.height)), tmpPath],
        { timeout: 8000, maxBuffer: 1024 });
      if (fs.existsSync(tmpPath)) {
        const buffer = fs.readFileSync(tmpPath);
        try { fs.unlinkSync(tmpPath); } catch {}
        return { buffer, mimeType: 'image/png' };
      }
    } catch (e) { console.error('[capture] helper capture-region failed:', e.message); }
    try { fs.unlinkSync(tmpPath); } catch {}
  }
  throw new Error('capture-region: native helper unavailable');
}

/**
 * Activate a specific browser tab by HWND + title via UIAutomation InvokePattern.
 * Runs in its own PS process so the accessibility tree is fresh.
 */
async function activateTab(hwnd, tabTitle) {
  // Signed native helper first (no powershell.exe). Falls through to PowerShell
  // if it's missing or doesn't recognize the command (e.g. a stale build).
  const _uia = require('./uiaHelper');
  if (_uia.available()) {
    let r = null;
    try { r = await _uia.run('activate-tab', [String(hwnd), String(tabTitle)], { timeout: 6000, maxBuffer: 1024 }); }
    catch (e) { console.error('[QM activateTab] helper failed:', e.message); }
    if (r !== null) return; // helper handled it
    // else: helper missing/stale \u2014 no fallback
  }
  // No PowerShell fallback \u2014 helper-only (EDR safety).
  return;
}

/**
 * Which tab each browser window is CURRENTLY SHOWING, keyed by hwnd.
 *
 * A Chromium window's title IS its active tab's title plus a browser suffix, so
 * the frontmost tab of every window is knowable without touching any of them.
 *
 * That is what makes the cheapest rung of the tab ladder free. Reading a tab
 * normally means targeting it by title, which makes winCapture drive an
 * InvokePattern switch — the browser visibly flips tabs. But a tab that is
 * ALREADY frontmost needs no targeting at all: read its window as an ordinary
 * window and you get that tab, with nothing moving on screen.
 *
 * Used for that, and to remember which tab to restore after the screenshot path
 * does have to switch.
 *
 * @returns {Map<string,string>} hwnd → the window's active tab title (browser
 *          suffix stripped). Non-browser windows map to their plain title.
 */
const { stripBrowserSuffix } = require('./activeTabGate');

function getActiveTabTitles() {
  const out = new Map();
  try {
    for (const w of getVisibleWindows()) {
      if (!w || !w.title) continue;
      out.set(String(w.hwnd), stripBrowserSuffix(w.title));
    }
  } catch { /* an enumeration failure just means nothing is known to be frontmost */ }
  return out;
}

/**
 * The tab ONE window is showing right now, read live from the OS (its title,
 * browser suffix removed). Null when unknown. Unlike recentApps — which the
 * focus poller refreshes every 300 ms and can lag a tab switch — this is the
 * window's title at the moment of the call.
 */
function getActiveTabTitle(hwnd) {
  if (!hwnd || String(hwnd) === '0') return null;
  try {
    const t = require('./winEnum').getWindowTitle(hwnd);
    return t ? stripBrowserSuffix(t) : null;
  } catch { return null; }
}

/**
 * Capture one or more app windows by HWND, stitch them vertically,
 * and return { imageBuffer, mimeType }.
 *
 * Uses Electron's desktopCapturer (Windows Graphics Capture API) which correctly
 * handles GPU-rendered content (Figma WebGL canvas, games, video, etc.) — unlike
 * PrintWindow/CopyFromScreen which use GDI and produce black images for GPU content.
 *
 * @param {Array<{hwnd:string, tabTitle?:string, tabIndex?:number, displayName?:string}>} specs
 */
async function captureAppWindowsByHwnds(specs) {
  if (!specs || specs.length === 0 || process.platform !== 'win32') return null;

  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const images = []; // array of NativeImage objects

  // Build a lookup of hwnd → current window title ONCE before the loop.
  // Used to determine the original active tab before any switching.
  // Calling getVisibleWindows() inside the loop per-spec is unnecessary and adds overhead.
  let _winTitleMap = null;
  const _getOrigTabTitle = (hwnd) => {
    if (!_winTitleMap) _winTitleMap = getActiveTabTitles();
    return _winTitleMap.get(String(hwnd)) || null;
  };

  // Collect ONE restore per hwnd (keyed on the FIRST-captured original tab title,
  // which represents Chrome's state before any of our switches).
  // Firing restores inside the loop (async) caused the restore PS process to race with
  // the NEXT spec's activateTab, making UIAutomation unstable and causing NOMATCH.
  // Firing all restores simultaneously also floods UIAutomation concurrently — use a Map
  // so only ONE restore fires per Chrome window after all captures are done.
  const _restoreMap = new Map(); // hwnd → origTabTitle (first captured = true original)

  for (const spec of specs) {
    try {
      if (spec.tabTitle) {
        // Record the original tab ONCE per hwnd (before any switching on that window).
        if (!_restoreMap.has(spec.hwnd)) {
          const orig = _getOrigTabTitle(spec.hwnd);
          if (orig && orig !== spec.tabTitle) _restoreMap.set(spec.hwnd, orig);
        }

        await activateTab(spec.hwnd, spec.tabTitle);
        await new Promise(r => setTimeout(r, 800)); // let Chrome finish switching + GPU render
      }

      // Use PrintWindow (PW_RENDERFULLCONTENT) directly — avoids desktopCapturer.getSources()
      // which triggers Windows Graphics Capture initialization in the GPU compositor,
      // causing system-wide rendering freezes. PrintWindow handles hardware-accelerated
      // content (Electron, Chrome, Spotify, etc.) correctly on Windows 8+.
      const b64 = await _printWindowFull(spec.hwnd);
      if (b64) {
        images.push(nativeImage.createFromBuffer(Buffer.from(b64, 'base64')));
        console.log(`[QM captureByHwnds] PrintWindow captured hwnd=${spec.hwnd}`);
      } else {
        console.log(`[QM captureByHwnds] PrintWindow failed for hwnd=${spec.hwnd}`);
      }
    } catch (e) {
      console.error('[QM captureByHwnds] spec error:', spec.hwnd, e?.message);
    }
  }

  // Restore each Chrome window to its original tab — one PS process per hwnd, no concurrency.
  for (const [hwnd, origTabTitle] of _restoreMap) {
    activateTab(hwnd, origTabTitle).catch(() => {});
  }

  if (images.length === 0) return null;

  // Write each thumbnail as a temp PNG, stitch with PS, return resized JPEG
  const tmpPngs = images.map((img, i) => {
    const p = path.join(os.tmpdir(), `qm_cap_${uid}_${i}.png`);
    fs.writeFileSync(p, img.toPNG());
    return p;
  });

  const outPath = path.join(os.tmpdir(), `qm_multi_${uid}.jpg`);

  let capturedPath;
  const _uia = require('./uiaHelper');
  if (_uia.available()) {
    // Signed native helper stitch (System.Drawing) — no powershell.exe.
    try { await _uia.run('stitch-images', [outPath, ...tmpPngs], { timeout: 10000, maxBuffer: 1024 }); }
    catch (e) { console.error('[QM stitch] helper failed:', e.message); }
    if (fs.existsSync(outPath)) {
      tmpPngs.forEach(f => { try { fs.unlinkSync(f); } catch {} });
      capturedPath = outPath;
    }
    // else: helper missing/stale — no fallback (EDR safety)
  }
  if (!capturedPath) {
    // No PowerShell fallback — helper-only (EDR safety). Clean up and bail.
    tmpPngs.forEach(f => { try { fs.unlinkSync(f); } catch {} });
    return null;
  }

  const buffer = fs.readFileSync(capturedPath);
  try { fs.unlinkSync(capturedPath); } catch {}

  let finalBuffer = buffer;
  let finalMime = 'image/jpeg';
  try {
    const ni = nativeImage.createFromBuffer(buffer);
    const { width } = ni.getSize();
    const resized = width > 1280 ? ni.resize({ width: 1280, quality: 'best' }) : ni;
    finalBuffer = resized.toJPEG(82);
  } catch {}

  return { imageBuffer: finalBuffer, mimeType: finalMime };
}

/**
 * Capture a FULL window via Win32 PrintWindow (PW_RENDERFULLCONTENT).
 * Works on minimized/hidden windows — no need for the window to be visible.
 * Returns base64 JPEG string or null on failure.
 */
async function _printWindowFull(hwnd) {
  if (!hwnd) return null;
  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const tmpPath = path.join(os.tmpdir(), `qm_pw_${uid}.png`);

  // Signed native helper only (no powershell.exe → not flagged by EDR).
  const _uia = require('./uiaHelper');
  if (_uia.available()) {
    try {
      await _uia.run('capture-window', [String(hwnd), tmpPath], { timeout: 8000, maxBuffer: 1024 });
      if (fs.existsSync(tmpPath)) {
        const buffer = fs.readFileSync(tmpPath);
        try { fs.unlinkSync(tmpPath); } catch {}
        const ni = nativeImage.createFromBuffer(buffer);
        const { width } = ni.getSize();
        const resized = width > 1280 ? ni.resize({ width: 1280, quality: 'best' }) : ni;
        return resized.toJPEG(82).toString('base64');
      }
    } catch (e) {
      console.log(`[QM _printWindowFull] helper failed hwnd=${hwnd}:`, e.message);
    }
    try { fs.unlinkSync(tmpPath); } catch {}
  }

  // No PowerShell fallback — helper-only (EDR safety).
  return null;
}

/**
 * Run a single PS batch — one or more specs processed in one powershell process.
 * Returns per-spec results: { text: string|null } for each spec in order.
 * @param {Array<spec>} batchSpecs
 * @param {number} charLimit
 * @returns {Promise<Array<string|null>>}  text per spec (null = skip/failed)
 */
async function runExtractBatch(batchSpecs, charLimit) {
  // Spec form for the native helper (passed as argv — no PS quote-doubling).
  const helperSpecs = batchSpecs.map(s => {
    if (s.tabTitle) return `${s.hwnd}|${s.tabTitle}`;
    if (s.tabIndex != null && s.tabIndex >= 0) return `${s.hwnd}:${s.tabIndex}`;
    return `${s.hwnd}`;
  });

  const _parseMarkers = (out) => {
    const results   = [];
    const lines     = out.split(/\r?\n/);
    let parseState  = 'idle';
    let title       = '';
    let bodyLines   = [];
    for (const line of lines) {
      if (line === '<<<QM_WINDOW_START>>>') {
        parseState = 'title'; title = ''; bodyLines = [];
      } else if (line === '<<<QM_WINDOW_BODY>>>') {
        parseState = 'body';
      } else if (line === '<<<QM_WINDOW_END>>>') {
        const text = bodyLines.join('\n').trim();
        results.push(text || null);
        parseState = 'idle';
      } else if (line === '<<<QM_WINDOW_SKIP>>>') {
        results.push(null);
      } else if (parseState === 'title') {
        title += line;
      } else if (parseState === 'body') {
        bodyLines.push(line);
      }
    }
    // Pad to batch length in case of parse issues
    while (results.length < batchSpecs.length) results.push(null);
    return results;
  };

  // Signed native helper only (no powershell.exe → not flagged by EDR).
  const helperOut = await require('./uiaHelper').run(
    'extract-windows', [String(charLimit), ...helperSpecs],
    { timeout: 20000, maxBuffer: 10 * 1024 * 1024, trim: false }
  );
  if (helperOut !== null) {
    const out = helperOut.trim();
    return out ? _parseMarkers(out) : batchSpecs.map(() => null);
  }

  // No PowerShell fallback \u2014 helper-only (EDR safety).
  return batchSpecs.map(() => null);
}

// How long a browser window that read nothing is given before the one more
// read (extractAccessibleText), and how a window is known to be a browser's:
// its title ends in the browser's name (activeTabGate's list).
const BROWSER_REREAD_MS = 700;
function _isBrowserWindow(hwnd) {
  try {
    const t = require('./winEnum').getWindowTitle(hwnd);
    return !!t && stripBrowserSuffix(t) !== t;
  } catch { return false; }
}

/**
 * Try to read the full text content of each selected window via UIAutomation TextPattern —
 * the same mechanism used by screen readers. Works on browser tabs, VS Code, Word, etc.
 *
 * Per-window budget: shared across all specs. Windows whose accessibility tree has no
 * meaningful text (Figma, Steam, games) are collected in `failedSpecs` so the caller
 * can screenshot them.
 *
 * @param {Array<{hwnd:string, tabIndex?:number, displayName?:string}>} specs
 * @returns {Promise<{ text: string|null, failedSpecs: Array }>}
 */
async function extractAccessibleText(specs) {
  if (!specs || specs.length === 0 || process.platform !== 'win32') return { text: null, failedSpecs: [] };

  const { tryExtractFromBrowser } = require('./pdfExtract');
  // Whole text first: each window gets an even share of the screen-text budget,
  // never under its floor (lib/contextBudget.js), so every one is represented
  // and none is cut short. The helper reads a page whole up to this share; only
  // a page longer than its share comes back as the part on screen (its note says
  // so). Before 2026-10-28 the share was 15000 characters in all, so a long page
  // came back as the part on screen and the rest was never read.
  const charLimit = require('./contextBudget').perSourceLimit(specs.length);

  // ── URL-based fast-path (PDF / Gmail thread) ──────────────────────────────
  // For browser-tab specs: read the address bar URL first.
  //   • PDF URL  → bypass UIAutomation and parse the full document with pdf-parse
  //   • Gmail URL → fetch the complete thread via the QuickMind API + Gmail API
  const pdfResultMap = new Map();  // spec → extracted text
  const nonPdfSpecs  = [];

  for (const s of specs) {
    if (s.hwnd && s.tabTitle) {
      const extracted = await tryExtractFromBrowser(s);
      if (extracted) { pdfResultMap.set(s, extracted); continue; }
    }
    nonPdfSpecs.push(s);
  }

  // ── UIAutomation path for non-PDF specs ───────────────────────────────────
  // Group browser-tab specs by HWND. Multiple tabs in the same Chrome window MUST be
  // processed in separate PS processes — Chrome's accessibility tree doesn't update
  // reliably between InvokePattern tab switches within a single process, causing all
  // reads to return the first active tab's content.
  const hwndTabCount = new Map();
  for (const s of nonPdfSpecs) {
    if (s.tabTitle) {
      hwndTabCount.set(s.hwnd, (hwndTabCount.get(s.hwnd) || 0) + 1);
    }
  }

  // Build batches: non-browser specs + single-tab HWNDs share one batch.
  // Same-window multi-tab specs each get their own isolated PS invocation.
  const sharedBatch   = [];
  const isolatedSpecs = [];

  for (const s of nonPdfSpecs) {
    const isBrowserTab = !!s.tabTitle;
    if (isBrowserTab && hwndTabCount.get(s.hwnd) > 1) {
      isolatedSpecs.push(s);
    } else {
      sharedBatch.push(s);
    }
  }

  // Map spec → result text (null = failed/skip)
  const resultMap = new Map();

  if (sharedBatch.length > 0) {
    const batchResults = await runExtractBatch(sharedBatch, charLimit);
    sharedBatch.forEach((s, i) => resultMap.set(s, batchResults[i] || null));
  }

  for (const s of isolatedSpecs) {
    const [result] = await runExtractBatch([s], charLimit);
    resultMap.set(s, result || null);
  }

  // CHROME BUILDS A PAGE'S TREE WHEN FIRST ASKED. The helper's window read does
  // not wait for it (its `tabs` command waits 500 ms after waking it), so the
  // first read of a browser window can come back empty with the page right
  // there (2026-10-28: a Zillow listing, price on screen, read as nothing). A
  // whole-window read (no tab title: nothing is switched) of a browser window
  // that read nothing is read once more after a pause.
  const _again = nonPdfSpecs.filter(s => !s.tabTitle && !resultMap.get(s) && _isBrowserWindow(s.hwnd));
  if (_again.length > 0) {
    await new Promise(r => setTimeout(r, BROWSER_REREAD_MS));
    const second = await runExtractBatch(_again, charLimit);
    _again.forEach((s, i) => { if (second[i]) resultMap.set(s, second[i]); });
    console.log(`[QM extract] ${_again.length} browser window(s) read nothing; read again after ${BROWSER_REREAD_MS} ms: ${second.filter(Boolean).length} now readable`);
  }

  // ── Merge results in original spec order ──────────────────────────────────
  const totalSpecs = specs.length;
  const blocks      = [];
  const failedSpecs = [];

  for (const s of specs) {
    const text = pdfResultMap.get(s) || resultMap.get(s);
    if (text) {
      blocks.push(totalSpecs > 1 ? `[${s.displayName || s.hwnd}]\n${text}` : text);
    } else {
      failedSpecs.push(s);
    }
  }

  if (blocks.length === 0) return { text: null, failedSpecs: specs.slice() };
  return { text: blocks.join('\n\n---\n\n'), failedSpecs };
}

/**
 * Capture the bottom portion of a specific window by HWND and return as a base64 JPEG string.
 * Uses Win32 PrintWindow (PW_RENDERFULLCONTENT) to render the window directly into a bitmap,
 * completely ignoring any overlapping windows (including QuickMind's own UI).
 * Works for any app including hardware-accelerated Electron/Chrome apps.
 *
 * @param {number|string} hwnd           Window handle
 * @param {number}        [heightFraction=0.15]  Fraction of window height to capture from bottom
 * @returns {Promise<string|null>}  Base64 JPEG string ready for chatViaAPI, or null on failure
 */
async function captureWindowBottomBase64(hwnd, heightFraction = 0.15) {
  if (process.platform !== 'win32' || !hwnd) return null;
  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const tmpPath = path.join(os.tmpdir(), `qm_field_${uid}.png`);

  const _readBottom = () => {
    const buffer = fs.readFileSync(tmpPath);
    try { fs.unlinkSync(tmpPath); } catch {}
    const ni = nativeImage.createFromBuffer(buffer);
    const { width } = ni.getSize();
    const resized = width > 1024 ? ni.resize({ width: 1024, quality: 'best' }) : ni;
    return resized.toJPEG(85).toString('base64');
  };

  // Signed native helper only (no powershell.exe → not flagged by EDR).
  const _uia = require('./uiaHelper');
  if (_uia.available()) {
    try {
      await _uia.run('capture-window-bottom', [String(hwnd), String(heightFraction), tmpPath], { timeout: 8000, maxBuffer: 1024 });
      if (fs.existsSync(tmpPath)) return _readBottom();
    } catch (e) {
      console.log('[captureWindowBottomBase64] helper failed:', e.message);
    }
    try { fs.unlinkSync(tmpPath); } catch {}
  }

  // No PowerShell fallback — helper-only (EDR safety).
  return null;
}

module.exports = {
  _toPhysicalRect, _helperTakesPhysical,
  captureScreenshot,
  captureRegion,
  activateTab,
  captureAppWindowsByHwnds,
  _printWindowFull,
  runExtractBatch,
  extractAccessibleText,
  getActiveTabTitles,
  getActiveTabTitle,
  captureWindowBottomBase64,
};
