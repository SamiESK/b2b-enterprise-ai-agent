'use strict';

const { screen, app, net, BrowserWindow } = require('electron');
const { exec, spawn } = require('child_process');
const path = require('path');
const os   = require('os');
const fs   = require('fs');
const state = require('./appState');


const ICON_CACHE_MAX = 100;
const ICON_CACHE_VERSION = 11;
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
        return;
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
    const keys = Object.keys(saved).filter(k => k !== '__v');
    if (keys.length > ICON_CACHE_MAX) {
      for (const k of keys.slice(0, keys.length - ICON_CACHE_MAX)) delete saved[k];
    }
    fs.writeFileSync(_iconCachePath(), JSON.stringify(saved), 'utf8');
  } catch {}
}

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


function getIconPath(exePath) {
  if (process.platform !== 'darwin') return exePath;
  const match = exePath.match(/^(.+?\.app)(\/|$)/);
  return match ? match[1] : exePath;
}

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


const _faviconInflight = new Map();

const FAVICON_SOURCE_TIMEOUT_MS = 4000;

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
  const isImageBuf = (b) => {
    if (!b || b.length < 4) return false;
    if (b[0] === 0x89 && b[1] === 0x50) return true;
    if (b[0] === 0xFF && b[1] === 0xD8) return true;
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true;
    if (b[0] === 0x42 && b[1] === 0x4D) return true;
    if (b[0] === 0x00 && b[1] === 0x00 && (b[2] === 0x01 || b[2] === 0x02)) return true;
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return true;
    return false;
  };
  const fetchBuf = (url) => Promise.race([
    (async () => {
      try {
        const res = await net.fetch(url, { bypassCustomProtocolHandlers: false, signal: AbortSignal.timeout(FAVICON_SOURCE_TIMEOUT_MS) });
        if (!res.ok) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 100 || !isImageBuf(buf)) return null;
        return buf;
      } catch { return null; }
    })(),
    new Promise((resolve) => setTimeout(() => resolve(null), FAVICON_SOURCE_TIMEOUT_MS + 250)),
  ]);
  const toDataUrl = (buf) => {
    const mime = buf[0] === 0x89 ? 'image/png'
               : buf[0] === 0xFF ? 'image/jpeg'
               : buf[0] === 0x47 ? 'image/gif'
               : 'image/x-icon';
    return `data:${mime};base64,${buf.toString('base64')}`;
  };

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

function getFocusedAppName() {
  if (state.lastFocusedApp?.app) return state.lastFocusedApp.app;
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

function _appIdentity(appName) {
  const s = String(appName || '').trim();
  if (!s) return '';
  const parts = s.split(/\s+-\s+/);
  return parts[parts.length - 1].trim().toLowerCase();
}

function shouldContinueConversation(currentAppName) {
  const cur = _appIdentity(currentAppName);
  const prev = _appIdentity(state.lastCommandAppName);
  state.lastCommandAppName = currentAppName;
  if (!prev || !cur) return true;
  return prev === cur;
}


const _OWN_APP = require('./ownApp').exactRe();
const _OWN_ANY = require('./ownApp').anyRe();

function captureLastFocusedApp() {
  try { require('./ownFieldDictation').captureOwnFocus(BrowserWindow); } catch { }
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
    setImmediate(() => exec(
      `osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`,
      { timeout: 2000 },
      (err, out) => {
        if (state.lastFocusedApp !== snap) return;
        const found = !err && out ? out.trim() : '';
        if (!found) return;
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
    const trackedHwnd = state.recentApps?.[0]?.hwnd;
    if (trackedHwnd) {
      state.lastFocusedApp = { platform: 'win32', hwnd: String(trackedHwnd), focusedControl: null, at: Date.now() };
    }
  }
}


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


function pushAppContextToStrip() {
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
const OFFICE_PROCESSES = new Set(['excel', 'winword', 'powerpnt', 'outlook', 'onenote', 'msaccess', 'mspub', 'visio', 'winproj']);

const MAC_BROWSER_APPS = new Set([
  'Google Chrome', 'Chromium', 'Brave Browser', 'Arc',
  'Opera', 'Vivaldi', 'Microsoft Edge', 'Safari', 'Firefox',
]);

const BROWSER_TITLE_SUFFIXES = [
  / [-–] Google Chrome$/i,
  / [-–] Microsoft[\s\u200B]*Edge$/i,
  / [-–—] Mozilla Firefox( Private Browsing)?$/i,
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


function macRegularId(exePath) { return `mac:app:${exePath}`; }
function macBrowserId(appName)  { return `mac:browser:${appName}`; }


function appNameFromMacPath(exePath) {
  const trimmed = exePath.replace(/\/+$/, '');
  const base    = path.basename(trimmed);
  if (base.endsWith('.app')) return base.slice(0, -4);
  return path.basename(trimmed, path.extname(trimmed));
}


let _macHandlerBusy = false;
let _macPending = null;
let _trackerInFlight = false;
let _trackerSkips = 0;

async function _getFileIconSafe(iconPath, ms = 1500) {
  try {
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


async function handleNewForegroundApp(exePathOrName, hwnd = null, windowTitle = '', appName = null) {
  const lower = exePathOrName.toLowerCase();
  if (_OWN_ANY.test(lower)) return;

  const isMac = process.platform === 'darwin';

  if (isMac) {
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
      if (_macPending) {
        const p = _macPending; _macPending = null;
        handleNewForegroundApp(p.exePathOrName, null, p.windowTitle, p.appName);
      }
    }
    return;
  }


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

  const persistedIcon = state._appIconCache[exePathOrName] || null;
  let iconDataUrl = persistedIcon;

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
      const isUwp = (!exePathOrName.includes('\\') && !exePathOrName.includes('/'))
        || exePathOrName.toLowerCase().includes('\\windowsapps\\');
      if (!isUwp && !_officeProc) persistIcon(exePathOrName, iconDataUrl);
    } catch {}
  }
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

  const isUwpLikely = (!exePathOrName.includes('\\') && !exePathOrName.includes('/'))
    || exePathOrName.toLowerCase().includes('\\windowsapps\\');
  if (isUwpLikely && !persistedIcon) {
    _resolveUwpIcon(name, hwnd).then(result => {
      if (!result || !result.iconDataUrl) return;
      const { iconDataUrl: fetchedIcon, fullExePath } = result;
      persistIcon(exePathOrName, fetchedIcon);
      if (fullExePath) persistIcon(fullExePath, fetchedIcon);
      const chip = state.recentApps.find(a => a.id === id);
      if (chip) { chip.iconDataUrl = fetchedIcon; pushAppContextToStrip(); }
    });
  }
}

let _lastMacForeApp = '';

async function _handleMacApp(exePathOrName, windowTitle, appName) {
  const macAppName = appName || appNameFromMacPath(exePathOrName);
  if (MAC_SYSTEM_PROCESSES.has(macAppName)) return;
  if (_OWN_ANY.test(macAppName) || _OWN_APP.test(macAppName)) return;

  const enteredApp = macAppName !== _lastMacForeApp;
  _lastMacForeApp = macAppName;

  if (MAC_BROWSER_APPS.has(macAppName)) {
    if (enteredApp) {
      try { require('./macCapture').offerJsAeIfOff(macAppName).catch(() => {}); } catch {}
    }
    await syncBrowserTabMac(exePathOrName, macAppName, windowTitle);
    return;
  }

  const id          = macRegularId(exePathOrName);
  const displayName = windowTitle || macAppName;
  const wasFocused  = state.currentFocusedExe === id;
  state.currentFocusedExe = id; state.currentFocusedAt = Date.now();

  const existing = state.recentApps.find(a => a.id === id);
  if (existing) {
    const iconPath = getIconPath(exePathOrName);
    const icon = existing.iconDataUrl || state._appIconCache[iconPath] || null;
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


async function syncBrowserTabMac(exePath, macAppName, windowTitle) {
  const normalized  = (windowTitle || '').replace(/[\u2013\u2014\u2012]/g, '-');
  const tabTitle    = extractTabTitle(normalized) || normalized || macAppName;

  const id = macBrowserId(macAppName);
  const wasFocused = state.currentFocusedExe === id;
  state.currentFocusedExe = id; state.currentFocusedAt = Date.now();

  const existing = state.recentApps.find(a => a.id === id);
  if (existing) {
    if (wasFocused && existing.tabTitle === tabTitle && existing.displayName === tabTitle) return;
    existing.displayName = tabTitle;
    existing.tabTitle    = tabTitle;
    pushAppContextToStrip();

    if (existing.faviconFor !== tabTitle) _debounceFaviconMac(id, macAppName);
    return;
  }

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


const _faviconDebounce = new Map();

async function syncBrowserTabWin(exePath, baseName, hwnd, windowTitle) {
  const rawTitle   = extractTabTitle(windowTitle) || windowTitle;
  const activeTitle = rawTitle.replace(/[\u2013\u2014\u2012]/g, '-');
  if (!activeTitle) return;

  if (hwnd) {
    if (!state._browserFocusTimes) state._browserFocusTimes = {};
    state._browserFocusTimes[hwnd] = Date.now();
    try { state._pokeBrowserTabPoll?.(hwnd); } catch {}
  }

  const id = `${hwnd}|${activeTitle}`;

  const existing = state.recentApps.find(a => a.id === id);
  if (existing) {
    existing.hwnd        = hwnd;
    existing.displayName = activeTitle;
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
    const cached = state._tabCache[cacheKey];
    if (cached && Date.now() - cached.ts < 10000) return;

    const _applyTitles = (out) => {
      if (!out || !out.trim()) return;
      const titles = out.trim().split('\n').map(t => t.trim()).filter(Boolean);
      const cleanTitles = titles.map(t => t.replace(/\s*[-–—]\s*(?:High\s+)?memory usage\s*[-–—]\s*[\d.,]+\s*[KMGT]?B\b/gi, '').trim());
      const prevFav = new Map((state._tabCache[cacheKey]?.data || []).map(t => [t.title, t.favicon]));
      const prevUrl = new Map((state._tabCache[cacheKey]?.data || []).map(t => [t.title, t.url]));
      state._tabCache[cacheKey] = {
        data: cleanTitles.map((title, i) => ({ title, url: prevUrl.get(title) || null, favicon: prevFav.get(title) || null, windowIndex: 1, tabIndex: i + 1 })),
        ts: Date.now(),
      };
    };
    require('./uiaHelper').run('tabs', [String(safeHwnd)], { timeout: 8000, trim: false }).then(helperOut => {
      if (helperOut !== null) { _applyTitles(helperOut); return; }
      return;
    });
  }, 1500));
}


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


function _fetchAndApplyFaviconWin(chipId, hwnd) {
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
  require('./uiaHelper').run('omnibox', [String(hwnd)], { timeout: 3000, trim: false }).then(helperOut => {
    if (helperOut !== null) { _onOut(helperOut); return; }
    return;
  });
}


function startAppTracking() {
  loadPersistedIconCache();

  if (process.platform === 'win32') {
    if (state._appTrackInterval) return;

    const { getForegroundApp } = require('./winEnum');
    const _gate = require('./idleGate').makeGate('appTracker');
    let lastExe = '', lastTitle = '';
    state._appTrackInterval = setInterval(() => {
      if (!_gate()) return;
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
    const { createFrontAppSchedule, TICK_MS } = require('./frontAppSchedule');
    _macSchedule = createFrontAppSchedule();
    _hookFrontAppHints();
    state._appTrackInterval = setInterval(() => {
      if (!state._macTrackerScriptPath) return;
      if (!_macGate()) return;
      try { if (BrowserWindow.getFocusedWindow() === state.mainWindow) return; } catch {}
      const now = Date.now();
      if (!_macSchedule.due(now, _frontPid())) return;

      if (_trackerInFlight) {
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

let _macSchedule = null;
let _lastSkipAt = 0;

function _trackerMiss() {
  _trackerSkips++;
  if (_trackerSkips === 5) console.warn('[focusTracker] frontmost read is not keeping up — app tracking is stalled');
}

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
  } catch { }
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


async function warmupMacIconCache() {
  if (process.platform !== 'darwin') return;
  try {
    const {
      getOpenAppsMac, resolveMacAppIcon, takeStaleIconPaths, getBrowserTabsMac,
    } = require('./macCapture');

    const macApps = await getOpenAppsMac();
    if (!macApps.length) return 0;

    await Promise.allSettled(macApps.map(async (a) => {
      const iconPath = getIconPath(a.exePath);
      if (state._appIconCache[iconPath]) return;
      const got = await resolveMacAppIcon(iconPath).catch(() => null);
      if (got) persistIcon(iconPath, got.dataUrl);
    }));
    _dropStaleIcons(takeStaleIconPaths());

    if (state.recentApps.length === 0) {
      const browsers = macApps.filter(a => MAC_BROWSER_APPS.has(a.appName));
      const seed = browsers[0] || macApps[0];
      if (seed) await _handleMacApp(seed.exePath, seed.title || '', seed.appName);
    }

    const browsers = macApps.filter(a => MAC_BROWSER_APPS.has(a.appName));
    (async () => {
      const { ensureChromeJSFromAE } = require('./macCapture');
      for (const b of browsers) {
        const tabs = await getBrowserTabsMac(b.appName).catch(() => []);
        const domains = new Set();
        for (const t of tabs) {
          try { const d = new URL(t.url).hostname; if (d && !domains.has(d)) { domains.add(d); fetchFavicon(t.url).catch(() => {}); } } catch { }
        }
        if (tabs.length) await ensureChromeJSFromAE(b.appName).catch(() => {});
      }
    })().catch(() => {});

    return macApps.length;
  } catch (e) {
    console.error('[focusTracker] warmupMacIconCache failed:', e.message);
    return 0;
  }
}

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
  getIconPath,
  macRegularId,
  persistIcon,
  dropStaleIcons: _dropStaleIcons,
  warmupMacIconCache,
  startAllAppsWatcher,
  startBrowserTabsPoller,
  fetchFavicon,
};
