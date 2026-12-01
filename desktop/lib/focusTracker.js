'use strict';

const { screen, app, net, BrowserWindow } = require('electron');
const { exec, spawn } = require('child_process');
const path = require('path');
const os   = require('os');
const fs   = require('fs');
const state = require('./appState');

// ── Persistent icon cache ─────────────────────────────────────────────────────
//
// Icons fetched via PowerShell (UWP) or app.getFileIcon are saved to a JSON
// file in the user data directory. On the next launch the cache is loaded
// before any app is tracked, so icons appear instantly without re-running PS.

const ICON_CACHE_MAX = 100; // max entries kept on disk
// Bump to invalidate stale persisted icons (e.g. a white/monochrome window icon
// cached before the colour-icon fix). On mismatch the cache file is dropped and
// icons re-extract with the current logic.
// 10: macOS icons were never verified, so LaunchServices' generic application
//     icon got cached and persisted as if it were real — every chip a white
//     square, forever. Anyone already holding a poisoned cache re-extracts.
// 11: app.getFileIcon answers for the file's TYPE on macOS (the generic
//     application icon for every .app), and it was the resolver's first
//     source: the first three bundles resolved in each process wore it and
//     were cached with it before the ledger could condemn it. It is no longer
//     a source on macOS; re-extract from the bundle's own icon.
const ICON_CACHE_VERSION = 11;  // 9: fix red↔blue swap in WM_GETICON extraction (orange Word)
let _iconCacheFile = null;

function _iconCachePath() {
  if (_iconCacheFile) return _iconCacheFile;
  _iconCacheFile = path.join(app.getPath('userData'), 'qm-icon-cache.json');
  return _iconCacheFile;
}

function loadPersistedIconCache() {
  try {
    const raw = fs.readFileSync(_iconCachePath(), 'utf8');
    const saved = JSON.parse(raw);
    if (saved && typeof saved === 'object') {
      if (saved.__v !== ICON_CACHE_VERSION) {
        try { fs.unlinkSync(_iconCachePath()); } catch {}
        return; // stale version → drop and re-extract
      }
      for (const [k, v] of Object.entries(saved)) { if (k !== '__v') state._appIconCache[k] = v; }
    }
  } catch {}
}

function persistIcon(key, dataUrl) {
  if (!key || !dataUrl) return;
  state._appIconCache[key] = dataUrl;
  try {
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(_iconCachePath(), 'utf8')) || {}; } catch {}
    if (saved.__v !== ICON_CACHE_VERSION) saved = {};
    saved.__v = ICON_CACHE_VERSION;
    saved[key] = dataUrl;
    // Trim to max size — drop oldest entries (never the __v marker).
    const keys = Object.keys(saved).filter(k => k !== '__v');
    if (keys.length > ICON_CACHE_MAX) {
      for (const k of keys.slice(0, keys.length - ICON_CACHE_MAX)) delete saved[k];
    }
    fs.writeFileSync(_iconCachePath(), JSON.stringify(saved), 'utf8');
  } catch {}
}

/**
 * Forget icons that were only later found to be placeholders.
 *
 * The system's stand-in icon is recognised by being handed out for several
 * unrelated apps, so the first few bundles to receive it are already cached
 * (and persisted) before there is enough evidence to condemn it. This evicts
 * them from memory and disk so the next resolve re-extracts.
 */
function _dropStaleIcons(paths) {
  if (!paths || !paths.length) return;
  for (const p of paths) delete state._appIconCache[p];
  try {
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(_iconCachePath(), 'utf8')) || {}; } catch {}
    let touched = false;
    for (const p of paths) { if (p in saved) { delete saved[p]; touched = true; } }
    if (touched) fs.writeFileSync(_iconCachePath(), JSON.stringify(saved), 'utf8');
  } catch {}
  console.warn(`[appicon] dropped ${paths.length} cached placeholder icon(s)`);
}

// ── Icon path helper ──────────────────────────────────────────────────────────

/**
 * On macOS the icon readers want the .app bundle path (e.g. /Applications/Safari.app),
 * not the binary inside the bundle (/Applications/Safari.app/Contents/MacOS/Safari).
 * Extract the bundle root, fall back to the original path on non-macOS.
 */
function getIconPath(exePath) {
  if (process.platform !== 'darwin') return exePath;
  const match = exePath.match(/^(.+?\.app)(\/|$)/);
  return match ? match[1] : exePath;
}

// Resolve a UWP/Store app's icon. Prefer the window icon when it's actually
// colourful (the icon Windows shows — correct for most apps, e.g. Outlook); fall
// the package StoreLogo: blue Outlook, green Spotify). The WM_GETICON window
// icon is unreliable for modern WebView2 apps (new Outlook hands out an orange
// window icon while its brand icon is blue), so use it only as a fallback when
// the manifest yields nothing. Returns { iconDataUrl, fullExePath }.
async function _resolveUwpIcon(name, hwnd) {
  try {
    const { getIconForProcess } = require('./uwpIcon');
    const r = await getIconForProcess(name);
    if (r && r.iconDataUrl) return r;
  } catch {}
  try {
    if (hwnd && process.platform === 'win32') {
      const { getWindowIconAsDataUrl } = require('./iconExtractor');
      const wi = getWindowIconAsDataUrl(hwnd);
      if (wi) return { iconDataUrl: wi, fullExePath: null };
    }
  } catch {}
  return null;
}

// ── Favicon fetching ──────────────────────────────────────────────────────────

// ONE DOWNLOAD PER DOMAIN AT A TIME. The tab lookup asks for every TAB, so five
// GitHub tabs were five sets of four requests for one icon, and the picker's
// own follow-up ask for a row (ipc/strip.js app-context:get-favicon) started
// yet another set while the first was still running. Asks for a domain already
// downloading now wait on that download.
const _faviconInflight = new Map();   // domain → Promise<data URL | null>

// Each source gets this long. The sources are fetched together and the best
// one is kept, so ONE host that never answers held the whole result back —
// and with downloads shared, it would hold back every later ask for that
// domain too.
const FAVICON_SOURCE_TIMEOUT_MS = 4000;

/**
 * Fetch the favicon for a page URL and return it as a base64 data URL.
 * Tries the site's own /favicon.ico first, then Google's favicon service as fallback.
 * Results are cached by domain.
 */
async function fetchFavicon(pageUrl) {
  let domain;
  try { domain = new URL(pageUrl).hostname; } catch { return null; }
  if (!domain) return null;
  if (state._faviconCache[domain]) return state._faviconCache[domain];
  if (_faviconInflight.has(domain)) return _faviconInflight.get(domain);
  const download = _downloadFavicon(domain).finally(() => _faviconInflight.delete(domain));
  _faviconInflight.set(domain, download);
  return download;
}

async function _downloadFavicon(domain) {
  // Reject non-image payloads (e.g. an HTML soft-404 page served for a missing
  // /apple-touch-icon.png) so they can't become a broken image in the picker.
  const isImageBuf = (b) => {
    if (!b || b.length < 4) return false;
    if (b[0] === 0x89 && b[1] === 0x50) return true;                       // PNG
    if (b[0] === 0xFF && b[1] === 0xD8) return true;                       // JPEG
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true;      // GIF
    if (b[0] === 0x42 && b[1] === 0x4D) return true;                       // BMP
    if (b[0] === 0x00 && b[1] === 0x00 && (b[2] === 0x01 || b[2] === 0x02)) return true; // ICO/CUR
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return true;   // RIFF/WEBP
    return false;
  };
  const fetchBuf = (url) => Promise.race([
    (async () => {
      try {
        const res = await net.fetch(url, { bypassCustomProtocolHandlers: false, signal: AbortSignal.timeout(FAVICON_SOURCE_TIMEOUT_MS) });
        if (!res.ok) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 100 || !isImageBuf(buf)) return null; // skip empty/placeholder/HTML
        return buf;
      } catch { return null; }
    })(),
    // The signal should end a slow source; this ends the WAIT whatever it does.
    new Promise((resolve) => setTimeout(() => resolve(null), FAVICON_SOURCE_TIMEOUT_MS + 250)),
  ]);
  const toDataUrl = (buf) => {
    const mime = buf[0] === 0x89 ? 'image/png'
               : buf[0] === 0xFF ? 'image/jpeg'
               : buf[0] === 0x47 ? 'image/gif'
               : 'image/x-icon';
    return `data:${mime};base64,${buf.toString('base64')}`;
  };

  // Pull from several sources in parallel and keep the LARGEST image (byte length
  // ≈ resolution). The site's apple-touch-icon and DuckDuckGo's service return
  // crisp ~180px icons; the bare /favicon.ico and Google's service are often a
  // blurry 16px. Picking the biggest keeps the picker icons sharp on hi-DPI.
  const bufs = (await Promise.all([
    fetchBuf(`https://icons.duckduckgo.com/ip3/${domain}.ico`),
    fetchBuf(`https://${domain}/apple-touch-icon.png`),
    fetchBuf(`https://${domain}/favicon.ico`),
    fetchBuf(`https://www.google.com/s2/favicons?domain=${domain}&sz=256`),
  ])).filter(Boolean);
  let result = null, bestLen = 0;
  for (const b of bufs) { if (b.length > bestLen) { bestLen = b.length; result = toDataUrl(b); } }

  if (result) state._faviconCache[domain] = result;
  return result;
}

// ── Focused app name resolution ───────────────────────────────────────────────
// Returns the display name of the app the user is currently (or was last) in.
// Used for tone detection (Slack=casual, Outlook=formal), paste markdown mode,
// and — sent to the server — deterministic app-scoped rule matching.
function getFocusedAppName() {
  // macOS: lastFocusedApp.app is the process name (e.g. "Slack")
  if (state.lastFocusedApp?.app) return state.lastFocusedApp.app;
  // Windows: match by currentFocusedExe or hwnd, fall back to first recent app
  if (state.recentApps?.length > 0) {
    let focused;
    if (state.currentFocusedExe) {
      focused = state.recentApps.find(a => a.id === state.currentFocusedExe);
    }
    if (!focused && state.lastFocusedApp?.hwnd) {
      focused = state.recentApps.find(a => a.hwnd === state.lastFocusedApp.hwnd);
    }
    if (!focused) focused = state.recentApps[0];
    return focused?.displayName || focused?.name || '';
  }
  return '';
}

// Normalizes a raw window title/display name down to the app it names — the
// trailing segment after the last " - " (the conventional spot: "Doc - Word",
// "Inbox - Outlook", "DM - EntryReady - Slack"). Falls back to the full string
// if there's no separator.
function _appIdentity(appName) {
  const s = String(appName || '').trim();
  if (!s) return '';
  const parts = s.split(/\s+-\s+/);
  return parts[parts.length - 1].trim().toLowerCase();
}

// Decide whether a NEW quick-command/dictation should carry forward the prior
// conversation, or be treated as a fresh topic. Unlike the overlay's persistent
// chat (an explicit thread the user manages), the mini strip/pill's "follow-up"
// carries forward automatically — which let an Outlook email reply bleed into
// an unrelated Slack conversation just because the user hadn't explicitly
// started a new chat. Comparing the trailing app identity (not the full window
// title, so switching documents/channels WITHIN the same app still counts as
// continuity) catches the concrete failure: Slack → Outlook resets; Slack DM →
// a different Slack channel does not.
function shouldContinueConversation(currentAppName) {
  const cur = _appIdentity(currentAppName);
  const prev = _appIdentity(state.lastCommandAppName);
  state.lastCommandAppName = currentAppName;
  if (!prev || !cur) return true; // unknown app either side — don't change existing behavior
  return prev === cur;
}

// ── Last-focused-app capture (for paste-back) ─────────────────────────────────

// This app's own names, a company's app's included (lib/ownApp.js, ADR 0037).
const _OWN_APP = require('./ownApp').exactRe();
const _OWN_ANY = require('./ownApp').anyRe();

/**
 * The app a dictation (or a command) will paste back into — the one in front
 * when the hotkey is pressed — recorded on state.lastFocusedApp.
 *
 * macOS: read natively first (lib/macSelection.js frontmostAppName, one
 * attribute, a millisecond). Only when that cannot answer (no Accessibility
 * grant, the FFI unavailable) does an osascript ask System Events.
 *
 * A SNAPSHOT BELONGS TO ONE HOTKEY. The osascript used to be the only reader,
 * with a 600 ms limit; when it ran over (a cold System Events, a busy Mac) or
 * failed, state.lastFocusedApp kept the answer from an EARLIER dictation and
 * the paste brought THAT app to the front: a Gmail reply was pasted into
 * Messages, and the user's Enter sent it there (2026-10-24). So while the
 * fallback has not answered, the app is unknown, and an unknown app pastes
 * into whatever is in front — which, with the pill never taking focus, is
 * still the app the user was in.
 *
 * Never records QuickMind itself (packaged name, or the dev Electron binary):
 * that happens when the user clicks INTO the always-open strip, and the app
 * they came from is the one to paste back into, so it is kept.
 *
 * QuickMind's OWN text fields are a separate question, answered by the caret
 * rather than the app: which QuickMind window has keyboard focus is recorded
 * here too (lib/ownFieldDictation.js), and a dictation is offered to it before
 * anything is pasted out. A focused field there takes the text; anything else
 * pastes back into the app recorded below, as it always did.
 */
function captureLastFocusedApp() {
  try { require('./ownFieldDictation').captureOwnFocus(BrowserWindow); } catch { /* the paste-back capture below must still run */ }
  if (process.platform === "darwin") {
    let name = null;
    try { name = require('./macSelection').frontmostAppName(); } catch { name = null; }
    if (name) {
      if (!_OWN_APP.test(name)) state.lastFocusedApp = { platform: "darwin", app: name, at: Date.now() };
      return;
    }
    const prev = state.lastFocusedApp;
    const snap = { platform: "darwin", app: null, at: Date.now() };
    state.lastFocusedApp = snap;
    // After the hotkey's start has gone out: launching a process is not free.
    setImmediate(() => exec(
      `osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`,
      { timeout: 2000 },
      (err, out) => {
        if (state.lastFocusedApp !== snap) return;   // a later hotkey has its own
        const found = !err && out ? out.trim() : '';
        if (!found) return;                           // unknown: paste into what is in front
        if (_OWN_APP.test(found)) { state.lastFocusedApp = prev || snap; return; }
        state.lastFocusedApp = { platform: "darwin", app: found, at: Date.now() };
      }
    ));
  } else if (process.platform === "linux") {
    exec("xdotool getactivewindow", { timeout: 600 },
      (err, out) => { if (!err && out.trim()) state.lastFocusedApp = { platform: "linux", wid: out.trim() }; }
    );
  } else if (process.platform === "win32") {
    try {
      const { captureFocus } = require('./winFocus');
      const { hwnd, focusedControl } = captureFocus();
      if (hwnd && hwnd !== 0) {
        state.lastFocusedApp = {
          platform: 'win32',
          hwnd: String(hwnd),
          focusedControl: focusedControl ? String(focusedControl) : null,
          at: Date.now(),
        };
        return;
      }
    } catch {}
    // captureFocus() returned 0 — fall back to the hwnd the PS app-watcher last recorded
    const trackedHwnd = state.recentApps?.[0]?.hwnd;
    if (trackedHwnd) {
      state.lastFocusedApp = { platform: 'win32', hwnd: String(trackedHwnd), focusedControl: null, at: Date.now() };
    }
  }
}

// ── Strip cursor tracking ─────────────────────────────────────────────────────

function startStripCursorTracking() {
  if (state._cursorTrackInterval) return;
  state._cursorTrackInterval = setInterval(() => {
    if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const b = state.miniStripWindow.getBounds();
    const onStrip = cursor.x >= b.x && cursor.x <= b.x + b.width &&
                    cursor.y >= b.y && cursor.y <= b.y + b.height;
    if (!onStrip) state.lastExternalCursorPoint = cursor;
  }, 250);
}

function stopStripCursorTracking() {
  clearInterval(state._cursorTrackInterval);
  state._cursorTrackInterval = null;
}

function persistActiveConversation(store, id) {
  if (id) store.set("activeConversationId", id);
  else store.delete("activeConversationId");
}

// ── App context bar ───────────────────────────────────────────────────────────

function pushAppContextToStrip() {
  // Pill and strip are the same window now, but still on two distinct
  // channels (each side's preload/renderer code listens for its own name) —
  // one guard, two sends, instead of the same guard duplicated per window.
  if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
    const ctx = { apps: state.recentApps, currentFocusedExe: state.currentFocusedExe || null };
    state.miniStripWindow.webContents.send('strip-app-context', ctx);
    state.miniStripWindow.webContents.send('pill-app-context', ctx);
  }
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    state.mainWindow.webContents.send('overlay-app-context', {
      apps: state.recentApps,
      currentFocusedExe: state.currentFocusedExe || null,
    });
  }
}

// ── Process filter lists ──────────────────────────────────────────────────────

const WIN_SYSTEM_PROCESSES = new Set([
  'explorer', 'searchhost', 'shellexperiencehost', 'startmenuexperiencehost',
  'runtimebroker', 'systemsettings', 'textinputhost', 'lockapp',
  'applicationframehost', 'searchapp', 'cortana', 'sihost', 'taskhostw',
  'dwm', 'csrss', 'winlogon', 'services', 'lsass', 'svchost',
  'conhost', 'dllhost', 'werfault', 'msedgewebview2',
]);

const MAC_SYSTEM_PROCESSES = new Set([
  'Finder', 'Dock', 'SystemUIServer', 'WindowServer', 'loginwindow',
  'Spotlight', 'NotificationCenter', 'ControlCenter', 'AirPlayUIAgent',
  'Accessibility Inspector', 'QuickMind', 'Electron',
]);
for (const n of require('./ownApp').ownNames()) MAC_SYSTEM_PROCESSES.add(n.charAt(0).toUpperCase() + n.slice(1));

const BROWSER_PROCESSES = new Set(['chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi', 'arc']);
// Office Click-to-Run processes — app.getFileIcon returns the GENERIC exe icon
// for these (icon resources live behind the C2R virtual filesystem), so their
// chip icons must come from the window (WM_GETICON) instead.
const OFFICE_PROCESSES = new Set(['excel', 'winword', 'powerpnt', 'outlook', 'onenote', 'msaccess', 'mspub', 'visio', 'winproj']);

const MAC_BROWSER_APPS = new Set([
  'Google Chrome', 'Chromium', 'Brave Browser', 'Arc',
  'Opera', 'Vivaldi', 'Microsoft Edge', 'Safari', 'Firefox',
]);

const BROWSER_TITLE_SUFFIXES = [
  / [-–] Google Chrome$/i,
  / [-–] Microsoft[\s\u200B]*Edge$/i,
  / [-–—] Mozilla Firefox( Private Browsing)?$/i,   // Firefox uses an EM dash
  / [-–] Brave$/i,
  / [-–] Brave Browser$/i,
  / [-–] Opera$/i,
  / [-–] Vivaldi$/i,
  / [-–] Arc$/i,
  / [-–] Safari$/i,
];

function extractTabTitle(windowTitle) {
  if (!windowTitle) return null;
  for (const rx of BROWSER_TITLE_SUFFIXES) {
    if (rx.test(windowTitle)) return windowTitle.replace(rx, '').trim() || null;
  }
  return null;
}

// ── macOS chip ID helpers ─────────────────────────────────────────────────────
//
// Windows uses HWND as a stable per-window identifier — the chip ID is
// `${hwnd}|${tabTitle}` so different Chrome windows get different chips,
// and navigating within a window just updates the existing chip's displayName.
//
// macOS has no equivalent of HWND. We use a stable per-app ID:
//   - Regular apps:  mac:app:<exePath>
//   - Browser apps:  mac:browser:<appName>   (e.g. "mac:browser:Safari")
//
// The chip's displayName / tabTitle are updated on every poll so the user
// always sees the current page title, but the chip NEVER disappears due to
// a title change.

function macRegularId(exePath) { return `mac:app:${exePath}`; }
function macBrowserId(appName)  { return `mac:browser:${appName}`; }

// ── macOS app name from path ──────────────────────────────────────────────────

function appNameFromMacPath(exePath) {
  const trimmed = exePath.replace(/\/+$/, '');
  const base    = path.basename(trimmed);
  if (base.endsWith('.app')) return base.slice(0, -4);
  return path.basename(trimmed, path.extname(trimmed));
}

// ── Concurrency guard for async handleNewForegroundApp ───────────────────────

let _macHandlerBusy = false;
let _macPending = null;          // most-recent app seen while the handler was busy
let _trackerInFlight = false;    // an osascript frontmost read is running
let _trackerSkips = 0;           // misses in a row: polls skipped because of it, failed reads

// app.getFileIcon can STALL indefinitely on macOS for some apps. Without a bound
// it hangs _handleMacApp, which (via the _macHandlerBusy guard) freezes ALL
// foreground-app tracking — the "Screen Context stuck on the last app" bug. Race
// it against a timeout so a slow/hung icon fetch can never block tracking.
async function _getFileIconSafe(iconPath, ms = 1500) {
  try {
    // macOS: go through the resolver, which reads the bundle's own icon and
    // VERIFIES what it gets back. `app.getFileIcon` is no use here: on macOS it
    // answers for the file's TYPE, so for any .app it is the generic application
    // icon, a plain white square, and this function used to hand that straight
    // to the chip. It looked like a successful extraction, so the renderer's
    // letter-tile fallback never ran and every chip showed the same square.
    if (process.platform === 'darwin') {
      const { resolveMacAppIcon } = require('./macCapture');
      const got = await Promise.race([
        resolveMacAppIcon(iconPath).catch(() => null),
        new Promise(resolve => setTimeout(() => resolve(null), ms)),
      ]);
      return got ? got.dataUrl : null;
    }
    return await Promise.race([
      app.getFileIcon(iconPath, { size: 'normal' }).then(img => img.toDataURL()).catch(() => null),
      new Promise(resolve => setTimeout(() => resolve(null), ms)),
    ]);
  } catch { return null; }
}

// ── Main handler ──────────────────────────────────────────────────────────────

async function handleNewForegroundApp(exePathOrName, hwnd = null, windowTitle = '', appName = null) {
  const lower = exePathOrName.toLowerCase();
  if (_OWN_ANY.test(lower)) return;

  const isMac = process.platform === 'darwin';

  if (isMac) {
    // Guard against concurrent async invocations from the poll loop (a concurrent
    // call can corrupt recentApps during an async icon fetch). But the guard must
    // NEVER stick: if _handleMacApp ever hangs (e.g. a stalled getFileIcon), a
    // permanently-true flag would freeze all tracking and the Screen Context would
    // be stuck on the last app. A watchdog force-clears it, and we remember the
    // latest app seen while busy so we process it the moment we're free.
    if (_macHandlerBusy) { _macPending = { exePathOrName, windowTitle, appName }; return; }
    _macHandlerBusy = true;
    let _settled = false;
    const _watchdog = setTimeout(() => { if (!_settled) _macHandlerBusy = false; }, 2500);
    try {
      await _handleMacApp(exePathOrName, windowTitle, appName);
    } finally {
      _settled = true;
      clearTimeout(_watchdog);
      _macHandlerBusy = false;
      // Process the most recent app that arrived while we were busy (so a burst of
      // app switches always converges on the CURRENT app, never a stale one).
      if (_macPending) {
        const p = _macPending; _macPending = null;
        handleNewForegroundApp(p.exePathOrName, null, p.windowTitle, p.appName);
      }
    }
    return;
  }

  // ── Windows path ─────────────────────────────────────────────────────────────

  const baseName = path.basename(exePathOrName, path.extname(exePathOrName)).toLowerCase();
  if (WIN_SYSTEM_PROCESSES.has(baseName)) return;

  const name = path.basename(exePathOrName, path.extname(exePathOrName));
  if (!name) return;

  state.currentFocusedExe = hwnd || exePathOrName; state.currentFocusedAt = Date.now();

  if (BROWSER_PROCESSES.has(baseName)) {
    await syncBrowserTabWin(exePathOrName, baseName, hwnd, windowTitle);
    return;
  }

  const displayName = windowTitle || name;
  const id = exePathOrName;

  if (state.recentApps[0]?.id === id) {
    if (hwnd) state.recentApps[0].hwnd = hwnd;
    state.recentApps[0].displayName = displayName;
    // Retry UWP icon fetch if chip still has generic icon
    const _isUwpLikely = (!exePathOrName.includes('\\') && !exePathOrName.includes('/'))
      || exePathOrName.toLowerCase().includes('\\windowsapps\\');
    if (_isUwpLikely && !state.recentApps[0].iconDataUrl) {
      _resolveUwpIcon(name, hwnd).then(result => {
        if (!result || !result.iconDataUrl) return;
        const { iconDataUrl: fetchedIcon, fullExePath } = result;
        state._appIconCache[exePathOrName] = fetchedIcon;
        if (fullExePath) state._appIconCache[fullExePath] = fetchedIcon;
        const chip = state.recentApps.find(a => a.id === id);
        if (chip) { chip.iconDataUrl = fetchedIcon; pushAppContextToStrip(); }
      });
    } else if (!state.recentApps[0].iconDataUrl && hwnd && process.platform === 'win32') {
      // Non-UWP chip still iconless (e.g. Office denied MainModule on first
      // sight) — grab the window's own icon now that we have its hwnd.
      try {
        const { getWindowIconAsDataUrl } = require('./iconExtractor');
        const wi = getWindowIconAsDataUrl(hwnd);
        if (wi) {
          state.recentApps[0].iconDataUrl = wi;
          persistIcon(exePathOrName, wi);
        }
      } catch {}
    }
    pushAppContextToStrip();
    return;
  }

  // Check the persisted cache first (loaded from disk at startup).
  // A hit here means we already ran PS successfully before — use it and skip PS entirely.
  const persistedIcon = state._appIconCache[exePathOrName] || null;
  let iconDataUrl = persistedIcon;

  // Office Click-to-Run exes DEFEAT app.getFileIcon: it succeeds but returns
  // Windows' GENERIC executable icon (the icon resources sit behind Office's
  // C2R virtual filesystem). Their windows carry the real brand icon, so for
  // Office prefer WM_GETICON first; getFileIcon stays the fallback.
  const _officeProc = OFFICE_PROCESSES.has(baseName);
  if (!iconDataUrl && _officeProc && hwnd && process.platform === 'win32') {
    try {
      const { getWindowIconAsDataUrl } = require('./iconExtractor');
      iconDataUrl = getWindowIconAsDataUrl(hwnd) || null;
      if (iconDataUrl) persistIcon(exePathOrName, iconDataUrl);
    } catch {}
  }
  if (!iconDataUrl) {
    try {
      const img = await app.getFileIcon(exePathOrName, { size: 'normal' });
      iconDataUrl = img.toDataURL();
      // Persist only for non-UWP, non-Office apps — UWP getFileIcon icons are
      // generic, and an Office generic here must not shadow a later window icon.
      const isUwp = (!exePathOrName.includes('\\') && !exePathOrName.includes('/'))
        || exePathOrName.toLowerCase().includes('\\windowsapps\\');
      if (!isUwp && !_officeProc) persistIcon(exePathOrName, iconDataUrl);
    } catch {}
  }
  // Universal last resort: the window's own icon (also covers the bare-name
  // case where MainModule access was denied and getFileIcon had no path).
  if (!iconDataUrl && hwnd && process.platform === 'win32') {
    try {
      const { getWindowIconAsDataUrl } = require('./iconExtractor');
      iconDataUrl = getWindowIconAsDataUrl(hwnd) || null;
      if (iconDataUrl) persistIcon(exePathOrName, iconDataUrl);
    } catch {}
  }

  state.recentApps = state.recentApps.filter(a => a.id !== id);
  state.recentApps.unshift({ id, name, displayName, exePath: exePathOrName, hwnd, iconDataUrl });
  if (state.recentApps.length > 10) state.recentApps.length = 10;
  pushAppContextToStrip();

  // Detect UWP apps two ways:
  // 1. Bare process name (no separators) — MainModule.FileName failed, watcher fell back to ProcessName
  // 2. Full path inside WindowsApps — MainModule.FileName worked but app.getFileIcon returns a generic icon
  const isUwpLikely = (!exePathOrName.includes('\\') && !exePathOrName.includes('/'))
    || exePathOrName.toLowerCase().includes('\\windowsapps\\');
  // console.log(`[focusTracker] new app: exePathOrName="${exePathOrName}" name="${name}" isUwpLikely=${isUwpLikely} currentIcon=${persistedIcon ? 'CACHED' : iconDataUrl ? 'HAS_ICON' : 'NO_ICON'}`);
  // Skip PS if we already have a real icon from the persisted cache
  if (isUwpLikely && !persistedIcon) {
    _resolveUwpIcon(name, hwnd).then(result => {
      if (!result || !result.iconDataUrl) return;
      const { iconDataUrl: fetchedIcon, fullExePath } = result;
      // Persist under both the bare name and the real full path so next launch is instant
      persistIcon(exePathOrName, fetchedIcon);
      if (fullExePath) persistIcon(fullExePath, fetchedIcon);
      const chip = state.recentApps.find(a => a.id === id);
      // console.log(`[focusTracker] chip found=${!!chip} id="${id}" recentApps ids:`, state.recentApps.map(a => a.id));
      if (chip) { chip.iconDataUrl = fetchedIcon; pushAppContextToStrip(); }
    });
  }
}

// Last real (non-QuickMind, non-system) foreground app — powers the
// entry-into-Chrome transition below. QuickMind's own strip/overlay is
// filtered before this updates, so clicking into QuickMind and back to the
// browser does NOT count as re-entering it (no prompt churn).
let _lastMacForeApp = '';

async function _handleMacApp(exePathOrName, windowTitle, appName) {
  const macAppName = appName || appNameFromMacPath(exePathOrName);
  if (MAC_SYSTEM_PROCESSES.has(macAppName)) return;
  if (_OWN_ANY.test(macAppName) || _OWN_APP.test(macAppName)) return;

  const enteredApp = macAppName !== _lastMacForeApp;
  _lastMacForeApp = macAppName;

  if (MAC_BROWSER_APPS.has(macAppName)) {
    // Proactive per-profile setup at the PERFECT moment: the user just landed
    // in the browser, so the frontmost window IS the profile they're using.
    // Probes the JS-from-AE toggle; off → the Enable dialog + automated menu
    // walk in that very window. Silent when already enabled / opted out.
    // Fire-and-forget — tab syncing must not wait on a dialog.
    if (enteredApp) {
      try { require('./macCapture').offerJsAeIfOff(macAppName).catch(() => {}); } catch {}
    }
    await syncBrowserTabMac(exePathOrName, macAppName, windowTitle);
    return;
  }

  // Regular macOS app — stable ID based on exe path
  const id          = macRegularId(exePathOrName);
  const displayName = windowTitle || macAppName;
  const wasFocused  = state.currentFocusedExe === id;
  state.currentFocusedExe = id; state.currentFocusedAt = Date.now();

  const existing = state.recentApps.find(a => a.id === id);
  if (existing) {
    const iconPath = getIconPath(exePathOrName);
    const icon = existing.iconDataUrl || state._appIconCache[iconPath] || null;
    // The same window read again: nothing for the windows to hear. Every read
    // used to send the whole list, every icon in it, to three listeners.
    if (wasFocused && existing.displayName === displayName && existing.iconDataUrl === icon) return;
    existing.displayName = displayName;
    existing.iconDataUrl = icon;
    pushAppContextToStrip();
    return;
  }

  const iconPath   = getIconPath(exePathOrName);
  let iconDataUrl  = state._appIconCache[iconPath] || null;
  if (!iconDataUrl) {
    iconDataUrl = await _getFileIconSafe(iconPath);
    if (iconDataUrl) state._appIconCache[iconPath] = iconDataUrl;
  }

  state.recentApps = state.recentApps.filter(a => a.id !== id);
  state.recentApps.unshift({
    id,
    name:        macAppName,
    displayName,
    appName:     macAppName,
    exePath:     exePathOrName,
    hwnd:        null,
    iconDataUrl,
  });
  if (state.recentApps.length > 10) state.recentApps.length = 10;
  pushAppContextToStrip();
}

// ── Browser tab tracking — macOS ──────────────────────────────────────────────
//
// Uses a stable per-browser ID (`mac:browser:<appName>`) so navigating between
// pages does NOT create a new chip.  The displayName / tabTitle update each poll.

async function syncBrowserTabMac(exePath, macAppName, windowTitle) {
  // Normalize em-dash → hyphen FIRST, then strip browser-name suffix from the title.
  // Safari titles: "YouTube — Safari" → "YouTube - Safari" → "YouTube"
  const normalized  = (windowTitle || '').replace(/[\u2013\u2014\u2012]/g, '-');
  const tabTitle    = extractTabTitle(normalized) || normalized || macAppName;

  const id = macBrowserId(macAppName);
  const wasFocused = state.currentFocusedExe === id;
  state.currentFocusedExe = id; state.currentFocusedAt = Date.now();

  const existing = state.recentApps.find(a => a.id === id);
  if (existing) {
    // The same tab read again: nothing to send, nothing to fetch. Every read
    // used to send the list to three listeners AND, 400 ms later, launch an
    // AppleScript for the tab's address and download its favicon: with a
    // browser in front, two AppleScripts a second (2026-11-05).
    if (wasFocused && existing.tabTitle === tabTitle && existing.displayName === tabTitle) return;
    // Update tab title in-place — chip identity is stable
    existing.displayName = tabTitle;
    existing.tabTitle    = tabTitle;
    pushAppContextToStrip();

    // Phase 2: the favicon, once per page — when the icon on the chip was
    // fetched for another title (or none was), never on every read.
    if (existing.faviconFor !== tabTitle) _debounceFaviconMac(id, macAppName);
    return;
  }

  // First time this browser is seen — create a chip
  const iconPath  = getIconPath(exePath);
  let iconDataUrl = state._appIconCache[iconPath] || null;
  if (!iconDataUrl) {
    iconDataUrl = await _getFileIconSafe(iconPath);
    if (iconDataUrl) state._appIconCache[iconPath] = iconDataUrl;
  }

  state.recentApps = state.recentApps.filter(a => a.id !== id);
  state.recentApps.unshift({
    id,
    name:        macAppName,
    displayName: tabTitle,
    tabTitle,
    appName:     macAppName,
    exePath,
    hwnd:        null,
    iconDataUrl,
  });
  if (state.recentApps.length > 10) state.recentApps.length = 10;
  pushAppContextToStrip();

  _debounceFaviconMac(id, macAppName);
}

// ── Browser tab tracking — Windows ───────────────────────────────────────────

const _faviconDebounce = new Map();

async function syncBrowserTabWin(exePath, baseName, hwnd, windowTitle) {
  const rawTitle   = extractTabTitle(windowTitle) || windowTitle;
  const activeTitle = rawTitle.replace(/[\u2013\u2014\u2012]/g, '-');
  if (!activeTitle) return;

  // Track when each browser window was last focused \u2014 the background tab poller
  // uses this to skip UIA enumeration of browsers the user hasn't touched recently.
  if (hwnd) {
    if (!state._browserFocusTimes) state._browserFocusTimes = {};
    state._browserFocusTimes[hwnd] = Date.now();
    // Cold/stale tab cache for this window? Warm it now (debounced in the
    // poller) so the picker shows tabs right after focusing a browser instead
    // of waiting up to 90s for the next background tick.
    try { state._pokeBrowserTabPoll?.(hwnd); } catch {}
  }

  const id = `${hwnd}|${activeTitle}`;

  const existing = state.recentApps.find(a => a.id === id);
  if (existing) {
    existing.hwnd        = hwnd;
    existing.displayName = activeTitle;
    // Refresh icon if it was missing when first seen (e.g. UWP app — now in cache after picker ran)
    if (!existing.iconDataUrl) existing.iconDataUrl = state._appIconCache[exePath] || null;
  } else {
    let iconDataUrl = state._appIconCache[exePath] || null;
    if (!iconDataUrl) {
      try {
        const img = await app.getFileIcon(exePath, { size: 'normal' });
        iconDataUrl = img.toDataURL();
        state._appIconCache[exePath] = iconDataUrl;
      } catch {}
    }
    state.recentApps = state.recentApps.filter(a => a.id !== id);
    state.recentApps.unshift({
      id,
      name:        baseName.charAt(0).toUpperCase() + baseName.slice(1),
      displayName: activeTitle,
      tabTitle:    activeTitle,
      appName:     null,
      exePath,
      hwnd,
      iconDataUrl,
    });
    if (state.recentApps.length > 10) state.recentApps.length = 10;
  }

  state.currentFocusedExe = id; state.currentFocusedAt = Date.now();
  pushAppContextToStrip();

  if (_faviconDebounce.has(hwnd)) clearTimeout(_faviconDebounce.get(hwnd));
  _faviconDebounce.set(hwnd, setTimeout(() => {
    _faviconDebounce.delete(hwnd);
    _fetchAndApplyFaviconWin(id, hwnd);
  }, 400));

  // Preload browser tabs in background so they're cached when the user clicks +.
  // Debounced to 1.5s after last tab switch to avoid firing during rapid switching.
  _preloadBrowserTabs(baseName, hwnd);
}

const _tabPreloadDebounce = new Map();
function _preloadBrowserTabs(appName, hwnd) {
  if (process.platform !== 'win32' || !hwnd) return;
  const safeHwnd = parseInt(hwnd, 10);
  if (!safeHwnd) return;

  const key = `preload_${safeHwnd}`;
  if (_tabPreloadDebounce.has(key)) clearTimeout(_tabPreloadDebounce.get(key));
  _tabPreloadDebounce.set(key, setTimeout(() => {
    _tabPreloadDebounce.delete(key);
    if (!state._tabCache) state._tabCache = {};
    const cacheKey = `tabs_${safeHwnd}`;
    // Skip if already cached recently
    const cached = state._tabCache[cacheKey];
    if (cached && Date.now() - cached.ts < 10000) return;

    const _applyTitles = (out) => {
      if (!out || !out.trim()) return;
      const titles = out.trim().split('\n').map(t => t.trim()).filter(Boolean);
      // Strip Chrome's memory-saver badge — current builds say "High memory usage
      // - 1.5 GB" (GB, decimal, "High"), which the old MB-only regex missed.
      const cleanTitles = titles.map(t => t.replace(/\s*[-–—]\s*(?:High\s+)?memory usage\s*[-–—]\s*[\d.,]+\s*[KMGT]?B\b/gi, '').trim());
      // Preserve any favicons we already resolved for these titles — this
      // lightweight preloader only re-reads titles, so it must NOT wipe favicons
      // (otherwise the picker reopens favicon-less and every tab falls back to the
      // generic browser icon).
      const prevFav = new Map((state._tabCache[cacheKey]?.data || []).map(t => [t.title, t.favicon]));
      // …and the same for each tab's URL: the screen-context tab ladder looks a
      // pinned tab's address up here (commandContext _lookupTabUrl). Writing
      // url: null on every focus wiped the addresses the full tab poll had
      // resolved, and the cache was then served for minutes without them —
      // background tabs silently fell to "title only".
      const prevUrl = new Map((state._tabCache[cacheKey]?.data || []).map(t => [t.title, t.url]));
      state._tabCache[cacheKey] = {
        data: cleanTitles.map((title, i) => ({ title, url: prevUrl.get(title) || null, favicon: prevFav.get(title) || null, windowIndex: 1, tabIndex: i + 1 })),
        ts: Date.now(),
      };
    };
    // Signed native helper only (no powershell.exe → not flagged by EDR).
    // No PowerShell fallback — helper-only (EDR safety).
    require('./uiaHelper').run('tabs', [String(safeHwnd)], { timeout: 8000, trim: false }).then(helperOut => {
      if (helperOut !== null) { _applyTitles(helperOut); return; }
      return;
    });
  }, 1500));
}

// ── Favicon fetch — macOS ─────────────────────────────────────────────────────

const _macFaviconDebounce = new Map();

function _debounceFaviconMac(chipId, macAppName) {
  if (_macFaviconDebounce.has(chipId)) clearTimeout(_macFaviconDebounce.get(chipId));
  _macFaviconDebounce.set(chipId, setTimeout(() => {
    _macFaviconDebounce.delete(chipId);
    _fetchAndApplyFaviconMac(chipId, macAppName);
  }, 400));
}

function _fetchAndApplyFaviconMac(chipId, macAppName) {
  const { getBrowserTabUrlMac } = require('./macCapture');
  // The title this icon is FOR, taken now: by the time the download lands the
  // chip may name another tab. Insights' icon lookup (lib/appIconLookup) reads
  // it to give a site's row the favicon fetched for that site, and nothing else.
  const forTitle = state.recentApps.find(a => a.id === chipId)?.tabTitle || null;
  getBrowserTabUrlMac(macAppName).then(async pageUrl => {
    if (!pageUrl) return;
    const iconDataUrl = await fetchFavicon(pageUrl);
    if (!iconDataUrl) return;
    const chip = state.recentApps.find(a => a.id === chipId);
    if (chip) {
      chip.iconDataUrl = iconDataUrl;
      chip.faviconFor = forTitle;
      pushAppContextToStrip();
    }
  }).catch(() => {});
}

// ── Favicon fetch — Windows ───────────────────────────────────────────────────

function _fetchAndApplyFaviconWin(chipId, hwnd) {
  // As on macOS: the title this favicon is for, taken before the lookup.
  const forTitle = state.recentApps.find(a => a.id === chipId)?.tabTitle || null;
  const _onOut = async (out) => {
    if (!out || !out.trim()) return;
    let pageUrl = null;
    for (const line of out.trim().split('\n')) {
      const parts = line.trim().split('\t');
      if (parts[0] === 'URL' && parts.length >= 2) { pageUrl = parts.slice(1).join('\t').trim(); break; }
    }
    if (!pageUrl) return;
    if (!pageUrl.startsWith('http')) pageUrl = `https://${pageUrl}`;
    const iconDataUrl = await fetchFavicon(pageUrl);
    if (!iconDataUrl) return;
    const chip = state.recentApps.find(a => a.id === chipId);
    if (chip) { chip.iconDataUrl = iconDataUrl; chip.faviconFor = forTitle; pushAppContextToStrip(); }
  };
  // Signed native helper only (no powershell.exe → not flagged by EDR).
  // No PowerShell fallback — helper-only (EDR safety).
  require('./uiaHelper').run('omnibox', [String(hwnd)], { timeout: 3000, trim: false }).then(helperOut => {
    if (helperOut !== null) { _onOut(helperOut); return; }
    return;
  });
}

// ── App tracking ──────────────────────────────────────────────────────────────

function startAppTracking() {
  // Pre-load persisted icons so every app seen before shows its icon instantly
  loadPersistedIconCache();

  if (process.platform === 'win32') {
    if (state._appTrackInterval) return;

    // Native foreground-app poll via koffi (winEnum.getForegroundApp) — replaces
    // the persistent hidden powershell.exe watcher, which was a standing process
    // in the tree (flagged by EDR). Polls GetForegroundWindow + process exe path
    // + window title every 300ms and fires on change, exactly like the old
    // watcher's stdout lines did. No child process.
    const { getForegroundApp } = require('./winEnum');
    const _gate = require('./idleGate').makeGate('appTracker');
    let lastExe = '', lastTitle = '';
    state._appTrackInterval = setInterval(() => {
      if (!_gate()) return; // idle/locked — the foreground app isn't changing
      let info;
      try { info = getForegroundApp(); } catch { return; }
      if (!info || !info.exePath) return;
      const { hwnd, exePath, title } = info;
      if (exePath !== lastExe || (title !== '' && title !== lastTitle)) {
        lastExe = exePath;
        lastTitle = title;
        handleNewForegroundApp(exePath, hwnd, title);
      }
    }, 300);

  } else if (process.platform === 'darwin') {
    if (state._appTrackInterval) return;

    // Poll AppleScript every 800ms (feels near-instant to the user).
    //
    // The script tries System Events first (full info: appName, path, window title).
    // System Events requires macOS Automation permission — on first run macOS shows
    // a one-time dialog; once granted it works silently.
    //
    // If System Events is blocked (permission denied), falls back to
    // Standard Additions "path to frontmost application" — no permission needed,
    // gives the app path but no window title. Chips still appear, just without tab titles.
    // `my qmFW(fp)` — the FOCUSED window, not the front one. An always-on-top
    // panel tops the process z-order without ever being the window in use, and
    // Google Meet's screen-share bar is exactly that: while sharing, `front
    // window of fp` returned the bar for every Chrome read, so the chip stayed
    // stuck on the meeting no matter which tab the user moved to.
    const { AS_FOCUSED_WINDOW } = require('./macCapture');
    const scriptContent = AS_FOCUSED_WINDOW + `try
  tell application "System Events"
    set fp to first application process whose frontmost is true
    set n to name of fp
    try
      set p to POSIX path of file of fp
    on error
      set p to POSIX path of (path to frontmost application)
    end try
    try
      set w to name of (my qmFW(fp))
    on error
      set w to ""
    end try
    return n & tab & p & tab & w
  end tell
on error
  try
    set p to POSIX path of (path to frontmost application)
    return "" & tab & p & tab & ""
  on error
    return ""
  end try
end try`;

    const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
    state._macTrackerScriptPath = path.join(os.tmpdir(), `qm_tracker_${uid}.applescript`);
    try { fs.writeFileSync(state._macTrackerScriptPath, scriptContent, 'utf8'); } catch {}

    const _macGate = require('./idleGate').makeGate('appTracker(mac)');
    // WHEN TO READ (lib/frontAppSchedule.js). A read is a process launched,
    // System Events asked and the app in front asked for its window's title;
    // it ran every 1.1 s for as long as QuickMind ran, and a Mac felt it
    // (2026-11-05). Now it runs when the app in front is another process (an
    // in-process check every half second that launches nothing), shortly after
    // a click or a shortcut, and every 4 s otherwise — never closer than 1.1 s.
    const { createFrontAppSchedule, TICK_MS } = require('./frontAppSchedule');
    _macSchedule = createFrontAppSchedule();
    _hookFrontAppHints();
    state._appTrackInterval = setInterval(() => {
      if (!state._macTrackerScriptPath) return;
      if (!_macGate()) return; // idle/locked — skip the osascript spawn entirely
      // Skip the (expensive) osascript spawn ONLY while the overlay dashboard is
      // focused — there the user is inside QuickMind and external-app tracking
      // isn't needed. Do NOT skip for the mini strip: it's a focusable panel that
      // stays up while the user works in other apps, and it must keep tracking the
      // foreground app so "Screen Context" updates when they click e.g. Word.
      try { if (BrowserWindow.getFocusedWindow() === state.mainWindow) return; } catch {}
      const now = Date.now();
      if (!_macSchedule.due(now, _frontPid())) return;

      // ONE SPAWN AT A TIME. A read is given 2500ms, longer than reads are
      // apart, so a slow read overlaps the next one. Under load — a meeting
      // being transcribed, a screen share running, other osascript work queued
      // — the overlapping spawns starve each other, every one of them blows the
      // timeout, and `err` sends them all down the early return. The chip then
      // stops updating entirely and sits on whatever it last resolved, which is
      // indistinguishable from "it refuses to look at anything else".
      if (_trackerInFlight) {
        // Counted at the old pace (one per 1.1 s), so five still means ~5 s.
        if (now - _lastSkipAt >= 1100) { _lastSkipAt = now; _trackerMiss(); }
        return;
      }
      _trackerInFlight = true;
      _macSchedule.started(now);
      exec(
        `osascript "${state._macTrackerScriptPath}"`,
        { timeout: 2500 },
        (err, out) => {
          _trackerInFlight = false;
          if (err) {
            // A failed read is a miss too. Reads are seconds apart now, so one
            // that hangs times out before the next is due: counting only the
            // skips, a tracker failing every read would never say so.
            _trackerMiss();
            if (_trackerSkips >= 5) console.warn('[focusTracker] frontmost read failed:', err.message);
            return;
          }
          _trackerSkips = 0;
          if (!out.trim()) return;
          const parts    = out.trim().split('\t');
          const macName  = parts[0]?.trim() || '';
          const macPath  = parts[1]?.trim() || '';
          const macTitle = parts[2]?.trim() || '';
          if (!macPath) return;
          const resolvedName = macName || appNameFromMacPath(macPath);
          handleNewForegroundApp(macPath, null, macTitle, resolvedName);
        }
      );
    }, TICK_MS);
  }
}

// ── When the macOS front-app check reads ─────────────────────────────────────
let _macSchedule = null;
let _lastSkipAt = 0;

// A miss: a tick that found the last read still running, or a read that
// failed. Only ever complain once per stall, and only after enough misses in
// a row that this is a real stall and not one slow read.
function _trackerMiss() {
  _trackerSkips++;
  if (_trackerSkips === 5) console.warn('[focusTracker] frontmost read is not keeping up — app tracking is stalled');
}

// The app in front, asked in this process (lib/macSelection.js frontmostPid):
// no process launched, no app asked. null when it cannot say, and for the rest
// of the run once a call is slow: the old rhythm is better than a main thread
// that waits.
let _pidCheckOff = false;
function _frontPid() {
  if (_pidCheckOff) return null;
  const t0 = Date.now();
  let pid = null;
  try { pid = require('./macSelection').frontmostPid(); } catch { pid = null; }
  const ms = Date.now() - t0;
  if (ms > 150) {
    _pidCheckOff = true;
    console.warn(`[focusTracker] the in-process front-app check took ${ms}ms; reading every 1.1 s instead`);
  }
  return pid;
}

// A click, or a key pressed with ⌘ ⌃ or ⌥ (⌘-Tab, ⌘-1 for a tab, ⌘-O), can
// bring another window, tab or document to the front without changing the
// app: read soon after. Typing alone and scrolling cannot.
let _hintsHooked = false;
function _hookFrontAppHints() {
  if (_hintsHooked) return;
  try {
    const { uIOhook } = require('uiohook-napi');
    uIOhook.on('mousedown', () => { if (_macSchedule) _macSchedule.hint(Date.now()); });
    uIOhook.on('keydown', (e) => {
      if (_macSchedule && e && (e.metaKey || e.ctrlKey || e.altKey)) _macSchedule.hint(Date.now());
    });
    _hintsHooked = true;
  } catch { /* no input hook: the app check and the 4 s read still run */ }
}

function stopAppTracking() {
  if (state._winWatcher) {
    try { state._winWatcher.kill(); } catch {}
    state._winWatcher = null;
  }
  if (state._appTrackInterval) {
    clearInterval(state._appTrackInterval);
    state._appTrackInterval = null;
  }
  if (state._macTrackerScriptPath) {
    try { fs.unlinkSync(state._macTrackerScriptPath); } catch {}
    state._macTrackerScriptPath = null;
  }
}

// ── macOS cold-start warmup ───────────────────────────────────────────────────
//
// Called 2s after launch (from main.js) to:
//   1. Pre-populate the icon cache for all running apps so chips appear instantly.
//   2. Seed recentApps if still empty (QuickMind was frontmost the whole time,
//      so the poll kept filtering it out and never added anything).
//   3. Trigger the macOS Automation permission prompt for browsers so favicon
//      fetching works without requiring the user to open the + picker first.

async function warmupMacIconCache() {
  if (process.platform !== 'darwin') return;
  try {
    const {
      getOpenAppsMac, resolveMacAppIcon, takeStaleIconPaths, getBrowserTabsMac,
    } = require('./macCapture');

    const macApps = await getOpenAppsMac();
    if (!macApps.length) return 0;

    // 1. Warm icon cache — so icons appear instantly when user later switches to any app
    await Promise.allSettled(macApps.map(async (a) => {
      const iconPath = getIconPath(a.exePath);
      if (state._appIconCache[iconPath]) return;
      const got = await resolveMacAppIcon(iconPath).catch(() => null);
      // Only a VERIFIED icon goes in the cache. Caching a placeholder is worse
      // than caching nothing: the cache is persisted, so one bad warmup used to
      // pin white squares in place across every future launch.
      if (got) persistIcon(iconPath, got.dataUrl);
    }));
    _dropStaleIcons(takeStaleIconPaths());

    // 2. Seed recentApps if the poll never populated it (QuickMind was always frontmost)
    if (state.recentApps.length === 0) {
      const browsers = macApps.filter(a => MAC_BROWSER_APPS.has(a.appName));
      const seed = browsers[0] || macApps[0];
      if (seed) await _handleMacApp(seed.exePath, seed.title || '', seed.appName);
    }

    // 3. EVERY open browser, not just the first. Each one's first AppleScript
    //    call raises macOS's Automation prompt ("QuickMind wants to control
    //    Safari"), and a call made while that prompt is up times out empty. Only
    //    browsers[0] used to be warmed, so on a first launch the others showed
    //    no tabs the first time the picker opened. One at a time — macOS shows
    //    one prompt at a time anyway — and each browser's favicons are fetched
    //    into the cache, so the picker's first open has them.
    const browsers = macApps.filter(a => MAC_BROWSER_APPS.has(a.appName));
    (async () => {
      const { ensureChromeJSFromAE } = require('./macCapture');
      for (const b of browsers) {
        const tabs = await getBrowserTabsMac(b.appName).catch(() => []);
        const domains = new Set();
        for (const t of tabs) {
          try { const d = new URL(t.url).hostname; if (d && !domains.has(d)) { domains.add(d); fetchFavicon(t.url).catch(() => {}); } } catch { /* no URL */ }
        }
        // Chrome-family pages are READ (not just listed) through "Allow
        // JavaScript from Apple Events", off by default. Its consent prompt used
        // to wait for the first failed read, so the first question about a
        // Chrome tab always came back empty. Asked here instead — it prompts
        // only when the setting is definitely off, once per launch, and
        // honours "don't ask again". It waits for the answer now (a question
        // asked meanwhile waits on the same offer), so the favicons go first,
        // and the next browser's own macOS prompt never lands on top of it.
        if (tabs.length) await ensureChromeJSFromAE(b.appName).catch(() => {});
      }
    })().catch(() => {});

    return macApps.length;   // >0 lets the boot retry loop stop once apps are loaded
  } catch (e) {
    console.error('[focusTracker] warmupMacIconCache failed:', e.message);
    return 0;
  }
}

/**
 * The focused app plus, for a browser, the tab it is showing —
 * "Google Chrome — WhatsApp". The richest cheap description of where the user
 * is, and the string every style classifier is given.
 *
 * Lives here because it is made of focusTracker's own state; it used to be a
 * closure inside ipc/pill.js, which meant only the dictation path could reach
 * it while the command path made do with a bare app name.
 */
function focusedStyleContext() {
  const app = getFocusedAppName() || '';
  try {
    const focused = state.recentApps && state.recentApps[0];
    const title = (focused && focused.displayName) || '';
    const tabTitle = (focused && focused.tabTitle) || extractTabTitle(title) || '';
    if (tabTitle && tabTitle.toLowerCase() !== app.toLowerCase()) return `${app} — ${tabTitle}`;
    return app;
  } catch { return app; }
}

// These are called synchronously from main.js — actual work is handled by startAppTracking()
function startAllAppsWatcher() {}
function startBrowserTabsPoller() {}

module.exports = {
  focusedStyleContext,
  captureLastFocusedApp,
  getFocusedAppName,
  extractTabTitle,
  shouldContinueConversation,
  startStripCursorTracking,
  stopStripCursorTracking,
  persistActiveConversation,
  startAppTracking,
  stopAppTracking,
  pushAppContextToStrip,
  macBrowserId,
  // Insights' app icons (ipc/insightsIcons.js) read the same cache the chips
  // fill, under an app's bundle path (and fetchFavicon, exported below).
  getIconPath,
  macRegularId,
  // The open-apps list (ipc/strip.js) saves the icons it resolves the same
  // way, and forgets the ones later found to be placeholders.
  persistIcon,
  dropStaleIcons: _dropStaleIcons,
  warmupMacIconCache,
  startAllAppsWatcher,
  startBrowserTabsPoller,
  // ipc/strip.js has asked for this since the start, and it was never here.
  // The ask threw inside a catch-all, so on macOS — where the tab lookup has
  // no favicon database to fall back on — every tab in the context menu wore
  // its browser's logo, while the chip (which calls it from inside this file)
  // showed the site's icon.
  fetchFavicon,
};
