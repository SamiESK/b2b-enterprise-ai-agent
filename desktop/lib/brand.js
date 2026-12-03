'use strict';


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
let _setCompanyId = () => {};
let _brand = DEFAULT;
let _listeners = [];
let _updates = false;

const LOGO_UI_PX = 256;

function _cacheDir() { return _app ? path.join(_app.getPath('userData'), 'brand') : null; }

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
      } catch { }
      return `data:image/png;base64,${png.toString('base64')}`;
    } catch { }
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
    updates: _updates,
    off: require('./companyFeatures').offIn(true),
  });
}

function init(app, { setCompanyId } = {}) {
  _app = app;
  if (typeof setCompanyId === 'function') _setCompanyId = setCompanyId;
  _edition = require('./edition').detect({ userDataDir: app.getPath('userData') });
  _brand = _compute();
  try { _setCompanyId(_brand.companyId); } catch {}
  return _brand;
}

function get() { return _brand; }

function edition() { return _edition; }

function setUpdates(on) {
  _updates = !!on;
  _brand = _compute();
}

function featuresChanged() {
  if (!_edition || !_edition.enterprise) return _brand;
  _brand = _compute();
  _broadcast();
  return _brand;
}

function logoFile() {
  if (!_brand.enterprise) return null;
  const dir = _cacheDir();
  const files = [dir && path.join(dir, 'logo.png'), _edition && _edition.company && _edition.company.logoFile].filter(Boolean);
  for (const f of files) { try { if (fs.existsSync(f)) return f; } catch {} }
  return null;
}
function isEnterprise() { return !!_brand.enterprise; }

function appImage(quickmindFile) {
  if (!_brand.enterprise) return quickmindFile;
  const icon = _edition && _edition.company && _edition.company.iconFile;
  try { if (icon && fs.existsSync(icon)) return icon; } catch { }
  return logoFile();
}

function appIco() {
  if (!_brand.enterprise) return null;
  const ico = _edition && _edition.company && _edition.company.icoFile;
  try { return ico && fs.existsSync(ico) ? ico : null; } catch { return null; }
}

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

function registerIpc(ipcMain) {
  ipcMain.on('brand:get', (e) => { e.returnValue = _brand; });
  ipcMain.handle('brand:activate', (_e, key) => activate(key));
}

function _reset({ app = null, edition = null, updates = false } = {}) {
  _app = app; _edition = edition; _updates = !!updates; _brand = edition ? _compute() : DEFAULT; _listeners = [];
}

module.exports = { init, get, edition, setUpdates, featuresChanged, isEnterprise, text, logoFile, appImage, appIco, onChange, refresh, activate, registerIpc, DEFAULT, _reset };
