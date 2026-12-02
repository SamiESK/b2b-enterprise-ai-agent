'use strict';


const fs = require('fs');
const path = require('path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOLDER = 'companies';

function _id(companyId) {
  const id = String(companyId || '').trim().toLowerCase();
  if (!UUID_RE.test(id)) throw new Error(`not a company id: ${JSON.stringify(companyId)}`);
  return id;
}

function folderFor(companyId) {
  return `${FOLDER}/${_id(companyId)}`;
}

function companyFeedUrl(base, companyId) {
  let u;
  try { u = new URL(String(base || '')); } catch { throw new Error(`not an update host: ${JSON.stringify(base)}`); }
  if (u.protocol !== 'https:') throw new Error(`the update host must be https: ${base}`);
  if (u.search || u.hash) throw new Error(`the update host must be a plain folder: ${base}`);
  const dir = u.pathname.replace(/\/+$/, '');
  u.pathname = `${dir}/${folderFor(companyId)}/`;
  return u.toString();
}

function isOwnFeed(url, companyId) {
  let id;
  try { id = _id(companyId); } catch { return false; }
  let u;
  try { u = new URL(String(url || '')); } catch { return false; }
  if (u.protocol !== 'https:' || u.search || u.hash) return false;
  const p = u.pathname.replace(/\/+$/, '');
  return p.toLowerCase().endsWith(`/${FOLDER}/${id}`);
}

function bakedFeedUrl(resourcesPath = process.resourcesPath) {
  if (!resourcesPath) return null;
  let text;
  try { text = fs.readFileSync(path.join(resourcesPath, 'app-update.yml'), 'utf8'); } catch { return null; }
  const m = text.match(/^url:\s*(.+?)\s*$/m);
  return m ? m[1].replace(/^['"]|['"]$/g, '') : null;
}

function updatesFor(edition, { resourcesPath = process.resourcesPath } = {}) {
  if (!edition || !edition.enterprise) return { enabled: true, why: null, company: null };
  if (!edition.bundled || !edition.company) {
    return { enabled: false, why: 'a company\'s app activated with a key is updated by a new install', company: null };
  }
  const feed = bakedFeedUrl(resourcesPath);
  if (!isOwnFeed(feed, edition.company.id)) {
    return {
      enabled: false,
      why: feed ? 'this build\'s update feed is not the company\'s own, so it is not followed' : 'this build has no update feed (made before company feeds existed)',
      company: null,
    };
  }
  return { enabled: true, why: null, company: { id: edition.company.id, feedUrl: feed } };
}

module.exports = { FOLDER, folderFor, companyFeedUrl, isOwnFeed, bakedFeedUrl, updatesFor };
