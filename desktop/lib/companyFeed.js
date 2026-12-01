'use strict';

/**
 * companyFeed.js — a company's own update feed (ADR 0037, 2026-11-02 addendum).
 *
 * QuickMind's apps update from the root of the update host (package.json's
 * build.publish). A company's app updates from companies/<company id>/ on the
 * same host, which only that company's builds write
 * (.github/workflows/apps.yml). The rule everything here keeps:
 * A COMPANY'S APP FOLLOWS ITS OWN FOLDER AND NOTHING ELSE. QuickMind's feed
 * would replace the company's app with QuickMind; another company's would
 * replace it with that company's.
 *
 *   scripts/company-build.js   bakes companyFeedUrl() into the build (publish)
 *   apps.yml       uploads the build under folderFor()
 *   main.js / ipc/updater.js   turn updates on only when updatesFor() says the
 *                              feed baked into this build is the company's own
 *
 * Pure, but for reading the build's app-update.yml.
 */

const fs = require('fs');
const path = require('path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOLDER = 'companies';

function _id(companyId) {
  const id = String(companyId || '').trim().toLowerCase();
  if (!UUID_RE.test(id)) throw new Error(`not a company id: ${JSON.stringify(companyId)}`);
  return id;
}

/** The company's folder in the update bucket: "companies/<id>" (no slashes around it). */
function folderFor(companyId) {
  return `${FOLDER}/${_id(companyId)}`;
}

/** The feed's address: the company's folder under QuickMind's update host (`base`). */
function companyFeedUrl(base, companyId) {
  let u;
  try { u = new URL(String(base || '')); } catch { throw new Error(`not an update host: ${JSON.stringify(base)}`); }
  if (u.protocol !== 'https:') throw new Error(`the update host must be https: ${base}`);
  if (u.search || u.hash) throw new Error(`the update host must be a plain folder: ${base}`);
  const dir = u.pathname.replace(/\/+$/, '');
  u.pathname = `${dir}/${folderFor(companyId)}/`;
  return u.toString();
}

/**
 * Is `url` exactly this company's feed? https, and its path ends in
 * /companies/<this id>/ (QuickMind's root and every other company's folder
 * do not).
 */
function isOwnFeed(url, companyId) {
  let id;
  try { id = _id(companyId); } catch { return false; }
  let u;
  try { u = new URL(String(url || '')); } catch { return false; }
  if (u.protocol !== 'https:' || u.search || u.hash) return false;
  const p = u.pathname.replace(/\/+$/, '');
  // URL() has already folded "." and ".." segments, so this is the real folder.
  return p.toLowerCase().endsWith(`/${FOLDER}/${id}`);
}

/** The feed electron-builder baked into this build (Resources/app-update.yml), or null. */
function bakedFeedUrl(resourcesPath = process.resourcesPath) {
  if (!resourcesPath) return null;
  let text;
  try { text = fs.readFileSync(path.join(resourcesPath, 'app-update.yml'), 'utf8'); } catch { return null; }
  const m = text.match(/^url:\s*(.+?)\s*$/m);
  return m ? m[1].replace(/^['"]|['"]$/g, '') : null;
}

/**
 * Whether this app updates itself, and from where.
 *   QuickMind's own app          → yes, from its build's feed, as always
 *   a company's own build        → yes, ONLY if its baked feed is its own folder
 *   QuickMind's installer
 *   activated with a license key → no (its feed is QuickMind's)
 * @param {{ enterprise: boolean, bundled?: boolean, company?: {id: string}|null }} edition
 * @returns {{ enabled: boolean, why: string|null, company: {id: string, feedUrl: string}|null }}
 */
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
