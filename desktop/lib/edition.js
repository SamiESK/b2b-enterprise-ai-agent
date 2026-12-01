'use strict';

/**
 * edition.js — which app this is (ADR 0037): QuickMind, or a company's own app.
 *
 * A company's app is this same build with a company file:
 *   - a per-company build carries Resources/company.json and
 *     Resources/company-logo.png, written by the enterprise build workflow
 *     (QuickMind sets the company up, as its IT would);
 *   - a generic enterprise build (QM_EDITION=enterprise in its client.env) has
 *     none; it asks for the license key once and keeps the answer in
 *     userData/company.json;
 *   - in development, QM_COMPANY_CONFIG names a company.json.
 *
 * main.js reads the bundled answer before app 'ready' (the app's name and its
 * data folder come from it), so everything here is synchronous.
 *
 * A per-company build is its own app to the OS: its bundle id / AppUserModelID
 * is appIdFor(company id), made by scripts/company-build.js and read back here,
 * so it is stable across rebuilds and renames and says nothing about QuickMind.
 */

const fs = require('fs');
const path = require('path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_MAX = 60;

/** A company file's contents, or null when it is not one. */
function parseCompany(json) {
  if (!json || typeof json !== 'object') return null;
  const id = String(json.companyId || '').trim();
  const name = String(json.name || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
  if (!UUID_RE.test(id) || !name || name.length > NAME_MAX) return null;
  return { id: id.toLowerCase(), name };
}

function _readCompanyFile(file) {
  try { return parseCompany(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { return null; }
}

function bundledCompanyFile(resourcesPath = process.resourcesPath) {
  return resourcesPath ? path.join(resourcesPath, 'company.json') : null;
}

/** A company's own app's bundle id (macOS) and AppUserModelID (Windows). */
function appIdFor(companyId) {
  const id = String(companyId || '').trim().toLowerCase();
  if (!UUID_RE.test(id)) throw new Error('not a company id');
  return `ent.c${id.replace(/-/g, '')}`;
}

const QUICKMIND_APP_ID = 'com.quickmind.app';

/**
 * The AppUserModelID this install's shortcuts carry: the company's own for a
 * per-company build, QuickMind's otherwise (a generic enterprise build is
 * QuickMind's installer whatever key it was given).
 */
function appUserModelId(ed = detect()) {
  return ed && ed.bundled && ed.company ? appIdFor(ed.company.id) : QUICKMIND_APP_ID;
}

/**
 * The edition. `userDataDir` adds a key activated on this computer to the
 * places looked in; without it only the bundled file and the dev override count.
 *
 * `bundled` is true only for a per-company build's own file (Resources).
 *
 * @returns {{ enterprise: boolean, company: {id, name, logoFile: string|null, iconFile: string|null, icoFile: string|null}|null, source: string|null, bundled: boolean, needsActivation: boolean }}
 */
function detect({ userDataDir = null, env = process.env, resourcesPath = process.resourcesPath } = {}) {
  const bundled = bundledCompanyFile(resourcesPath);
  const sources = [
    env.QM_COMPANY_CONFIG || null,
    bundled,
    userDataDir ? path.join(userDataDir, 'company.json') : null,
  ].filter(Boolean);
  for (const file of sources) {
    const c = _readCompanyFile(file);
    if (!c) continue;
    const logo = path.join(path.dirname(file), 'company-logo.png');
    // The app icon's square picture (scripts/company-build.js), for the tray and
    // notifications. Builds from before it have only the logo. A Windows build
    // from 2026-11-09 also ships it as a multi-size .ico, which the tray takes
    // as it is.
    const icon = path.join(path.dirname(file), 'company-icon.png');
    const ico = path.join(path.dirname(file), 'company-icon.ico');
    return {
      enterprise: true,
      company: {
        ...c,
        logoFile: fs.existsSync(logo) ? logo : null,
        iconFile: fs.existsSync(icon) ? icon : null,
        icoFile: fs.existsSync(ico) ? ico : null,
      },
      source: file,
      bundled: file === bundled,
      needsActivation: false,
    };
  }
  if (String(env.QM_EDITION || '').toLowerCase() === 'enterprise') {
    return { enterprise: true, company: null, source: null, bundled: false, needsActivation: true };
  }
  return { enterprise: false, company: null, source: null, bundled: false, needsActivation: false };
}

/** Keep a company this computer activated with a license key (generic enterprise build). */
function saveActivated(userDataDir, company) {
  const c = parseCompany({ companyId: company && company.id, name: company && company.name });
  if (!c) throw new Error('not a company');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'company.json'), JSON.stringify({ companyId: c.id, name: c.name }, null, 2));
  return c;
}

module.exports = { detect, parseCompany, saveActivated, bundledCompanyFile, appIdFor, appUserModelId, QUICKMIND_APP_ID, UUID_RE };
