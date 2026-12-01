'use strict';

/**
 * brand.js — the name and logo this app shows (ADR 0037).
 *
 * QuickMind's own app: "QuickMind", its own icons, nothing changes.
 * A company's app (lib/edition.js): the company's one name and its logo, in
 * every window (brand-preload.js swaps them in the pages), in the main
 * process's own words (text()), on the Dock and in the tray. QuickDot is
 * called MagicDot there. The name and logo come with the app; this refreshes
 * them from the server on every launch so a change made in the License Manager
 * reaches people without a new build, and keeps the last good copy on disk for
 * an offline start.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT = Object.freeze({
  enterprise: false,
  companyId: null,
  name: 'QuickMind',
  dotName: 'QuickDot',
  logoDataUrl: null,
  needsActivation: false,
});

let _app = null;
let _edition = null;
let _setCompanyId = () => {};   // apiClient.setCompanyId, given by main.js
let _brand = DEFAULT;
let _listeners = [];
let _updates = false;   // a company's app updates itself (main.js, lib/companyFeed.js)

const LOGO_UI_PX = 256;   // pages draw it at 18–60 px; 256 covers 2× and 3× screens

function _cacheDir() { return _app ? path.join(_app.getPath('userData'), 'brand') : null; }

/** The logo the pages use: the last one fetched, else the one the app came with, made small. */
function _logoDataUrl() {
  const files = [];
  const dir = _cacheDir();
  if (dir) files.push(path.join(dir, 'logo.png'));
  if (_edition && _edition.company && _edition.company.logoFile) files.push(_edition.company.logoFile);
  for (const f of files) {
    try {
      if (!fs.existsSync(f)) continue;
      let png = fs.readFileSync(f);
      try {
        const { nativeImage } = require('electron');
        const img = nativeImage.createFromBuffer(png);
        const { width } = img.getSize();
        if (width > LOGO_UI_PX) png = img.resize({ width: LOGO_UI_PX, quality: 'best' }).toPNG();
      } catch { /* outside Electron (tests): use it as it is */ }
      return `data:image/png;base64,${png.toString('base64')}`;
    } catch { /* try the next */ }
  }
  return null;
}

function _cachedName() {
  try {
    const dir = _cacheDir();
    const j = dir ? JSON.parse(fs.readFileSync(path.join(dir, 'brand.json'), 'utf8')) : null;
    return j && _edition && _edition.company && j.companyId === _edition.company.id && typeof j.name === 'string' && j.name.trim() ? j.name.trim() : null;
  } catch { return null; }
}

function _compute() {
  if (!_edition || !_edition.enterprise) return DEFAULT;
  const c = _edition.company;
  return Object.freeze({
    enterprise: true,
    companyId: c ? c.id : null,
    name: c ? (_cachedName() || c.name) : '',
    dotName: 'MagicDot',
    logoDataUrl: c ? _logoDataUrl() : null,
    needsActivation: !c,
    // Its own update feed is in use: the pages show the update controls.
    updates: _updates,
    // What a company's app leaves out (lib/companyFeatures.js): meetings and
    // MagicDot. brand-preload.js hides every way into them; pages read it too.
    off: require('./companyFeatures').offIn(true),
  });
}

/**
 * Read the edition and the cached brand. Call once, after app 'ready'.
 * `setCompanyId` is apiClient's: every request then names the company.
 */
function init(app, { setCompanyId } = {}) {
  _app = app;
  if (typeof setCompanyId === 'function') _setCompanyId = setCompanyId;
  _edition = require('./edition').detect({ userDataDir: app.getPath('userData') });
  _brand = _compute();
  try { _setCompanyId(_brand.companyId); } catch {}
  return _brand;
}

function get() { return _brand; }

/** The edition init() read (lib/edition.js detect), or null before init. */
function edition() { return _edition; }

/** Whether this company's app updates itself from its own feed (main.js decides, once). */
function setUpdates(on) {
  _updates = !!on;
  _brand = _compute();
}

/** The company's logo as a file (the last one fetched, else the one the app came with), or null. */
function logoFile() {
  if (!_brand.enterprise) return null;
  const dir = _cacheDir();
  const files = [dir && path.join(dir, 'logo.png'), _edition && _edition.company && _edition.company.logoFile].filter(Boolean);
  for (const f of files) { try { if (fs.existsSync(f)) return f; } catch {} }
  return null;
}
function isEnterprise() { return !!_brand.enterprise; }

/**
 * The picture for a place where QuickMind shows its OWN mark — the tray, a
 * notification, QuickMind's row in a list of apps, the permission coach's
 * drag icon. In QuickMind's app, `quickmindFile`. In a company's app (ADR
 * 0037) never QuickMind's: the company's app icon (the build's square tile),
 * else its logo, else null — a caller draws nothing rather than QuickMind.
 */
function appImage(quickmindFile) {
  if (!_brand.enterprise) return quickmindFile;
  const icon = _edition && _edition.company && _edition.company.iconFile;
  try { if (icon && fs.existsSync(icon)) return icon; } catch { /* the logo, then */ }
  return logoFile();
}

/**
 * A company's app icon as a multi-size .ico (Windows builds from 2026-11-09),
 * or null: the Windows tray takes it as it is and picks the size drawn for
 * the screen's scaling, as QuickMind's own tray does with its .ico.
 */
function appIco() {
  if (!_brand.enterprise) return null;
  const ico = _edition && _edition.company && _edition.company.icoFile;
  try { return ico && fs.existsSync(ico) ? ico : null; } catch { return null; }
}

/**
 * The main process's own words in this app's name: "QuickMind" becomes the
 * company's, "QuickDot" becomes "MagicDot". QuickMind's app gets them back unchanged.
 */
function text(s) {
  if (!_brand.enterprise || typeof s !== 'string' || !_brand.name) return s;
  return s
    .replace(/\bQUICK\s?MIND\b/g, _brand.name.toUpperCase())
    .replace(/Quick\s?Mind/g, _brand.name)
    .replace(/\bQUICK\s?DOT\b/g, 'MAGICDOT')
    .replace(/Quick\s?Dot/g, 'MagicDot');
}

function onChange(fn) { _listeners.push(fn); return () => { _listeners = _listeners.filter((f) => f !== fn); }; }

function _broadcast() {
  try {
    const { BrowserWindow } = require('electron');
    for (const w of BrowserWindow.getAllWindows()) {
      try { if (!w.isDestroyed()) w.webContents.send('brand:changed', _brand); } catch {}
    }
  } catch {}
  for (const fn of _listeners) { try { fn(_brand); } catch {} }
}

function _apiBase() { return (process.env.API_BASE_URL || 'http://localhost:5050').replace(/\/$/, ''); }

/**
 * Fetch the company's current name and logo. Changes are kept on disk and
 * sent to every window. A failure keeps what the app already had.
 */
async function refresh(fetchImpl = globalThis.fetch) {
  if (!_brand.enterprise || !_brand.companyId || typeof fetchImpl !== 'function') return _brand;
  const id = encodeURIComponent(_brand.companyId);
  try {
    const r = await fetchImpl(`${_apiBase()}/api/enterprise/companies/${id}/brand`);
    if (!r.ok) return _brand;
    const b = await r.json();
    const dir = _cacheDir();
    fs.mkdirSync(dir, { recursive: true });
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(path.join(dir, 'brand.json'), 'utf8')); } catch {}
    if (b.logoHash && b.logoHash !== prev.logoHash) {
      const lr = await fetchImpl(`${_apiBase()}/api/enterprise/companies/${id}/logo?v=${encodeURIComponent(b.logoHash)}`);
      if (lr.ok) fs.writeFileSync(path.join(dir, 'logo.png'), Buffer.from(await lr.arrayBuffer()));
    }
    fs.writeFileSync(path.join(dir, 'brand.json'), JSON.stringify({ companyId: _brand.companyId, name: b.name, logoHash: b.logoHash || null }));
    const next = _compute();
    const changed = next.name !== _brand.name || next.logoDataUrl !== _brand.logoDataUrl;
    _brand = next;
    if (changed) _broadcast();
  } catch (e) {
    console.warn(`[brand] refresh failed (keeping the last name and logo): ${e.message}`);
  }
  return _brand;
}

/**
 * A license key typed into a generic enterprise build: the server names the
 * company it belongs to, and this computer keeps that answer.
 * Resolves { ok: true, brand } or { ok: false, error }.
 */
async function activate(licenseKey, fetchImpl = globalThis.fetch) {
  if (!_brand.enterprise) return { ok: false, error: 'This app does not take a license key.' };
  try {
    const r = await fetchImpl(`${_apiBase()}/api/enterprise/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: String(licenseKey || '') }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.company) return { ok: false, error: d.error || "That license key isn't right. Check it and try again." };
    require('./edition').saveActivated(_app.getPath('userData'), d.company);
    _edition = require('./edition').detect({ userDataDir: _app.getPath('userData') });
    _brand = _compute();
    try { _setCompanyId(_brand.companyId); } catch {}
    await refresh(fetchImpl);
    _broadcast();
    return { ok: true, brand: _brand };
  } catch (e) {
    return { ok: false, error: "Couldn't reach the server. Check your connection and try again." };
  }
}

/** The pages ask for the brand synchronously, before they draw (brand-preload.js). */
function registerIpc(ipcMain) {
  ipcMain.on('brand:get', (e) => { e.returnValue = _brand; });
  ipcMain.handle('brand:activate', (_e, key) => activate(key));
}

/** For tests: start over with a given edition. */
function _reset({ app = null, edition = null, updates = false } = {}) {
  _app = app; _edition = edition; _updates = !!updates; _brand = edition ? _compute() : DEFAULT; _listeners = [];
}

module.exports = { init, get, edition, setUpdates, isEnterprise, text, logoFile, appImage, appIco, onChange, refresh, activate, registerIpc, DEFAULT, _reset };
