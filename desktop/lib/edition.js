'use strict';


const fs = require('fs');
const path = require('path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_MAX = 60;

function parseCompany(json) {
  if (!json || typeof json !== 'object') return null;
  const id = String(json.companyId || '').trim();
  const name = String(json.name || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
  if (!UUID_RE.test(id) || !name || name.length > NAME_MAX) return null;
  const dataDir = String(json.dataDir || '').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '').replace(/\s+/g, ' ').trim();
  return dataDir && dataDir.length <= NAME_MAX && !/^\.+$/.test(dataDir)
    ? { id: id.toLowerCase(), name, dataDir }
    : { id: id.toLowerCase(), name };
}

function _readCompanyFile(file) {
  try { return parseCompany(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { return null; }
}

function bundledCompanyFile(resourcesPath = process.resourcesPath) {
  return resourcesPath ? path.join(resourcesPath, 'company.json') : null;
}

function appIdFor(companyId) {
  const id = String(companyId || '').trim().toLowerCase();
  if (!UUID_RE.test(id)) throw new Error('not a company id');
  return `ent.c${id.replace(/-/g, '')}`;
}

const QUICKMIND_APP_ID = 'com.quickmind.app';

function appUserModelId(ed = detect()) {
  return ed && ed.bundled && ed.company ? appIdFor(ed.company.id) : QUICKMIND_APP_ID;
}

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

function saveActivated(userDataDir, company) {
  const c = parseCompany({ companyId: company && company.id, name: company && company.name });
  if (!c) throw new Error('not a company');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'company.json'), JSON.stringify({ companyId: c.id, name: c.name }, null, 2));
  return c;
}

module.exports = { detect, parseCompany, saveActivated, bundledCompanyFile, appIdFor, appUserModelId, QUICKMIND_APP_ID, UUID_RE };
