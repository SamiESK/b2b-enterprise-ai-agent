'use strict';

/**
 * companyDownloads.js — where a company's own app is downloaded (ADR 0037).
 *
 * Every company build publishes its newest installers under fixed names in the
 * company's own folder of the update host (.github/workflows/apps.yml):
 *   <host>/companies/<id>/download/mac.dmg
 *   <host>/companies/<id>/download/windows.exe
 * The invitation used to link to the company's download only when QuickMind
 * staff had typed one into the License Manager, and said "Install the app your
 * organization gave you" otherwise (an enterprise tester, 2026-11-05: "does it
 * send a link for download to the person who is invited?"). Now it offers
 * these, each only once a build has put it there: a link to an installer that
 * does not exist yet is worse than none.
 *
 * The host is QuickMind's update host (desktop/package.json build.publish);
 * UPDATE_HOST_URL overrides it.
 */

const DEFAULT_HOST = 'https://pub-5fe1f33ffd044f149f21750c66b3f161.r2.dev/';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CACHE_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 4000;
const _cache = new Map();   // company id → { at, value }

function host(env = process.env) {
  const h = String((env && env.UPDATE_HOST_URL) || DEFAULT_HOST).trim();
  return h.endsWith('/') ? h : `${h}/`;
}

/** The two fixed addresses for a company, whether or not a build put them there. */
function downloadUrls(companyId, env = process.env) {
  const id = String(companyId || '').toLowerCase();
  if (!UUID_RE.test(id)) return null;
  const base = `${host(env)}companies/${id}/download/`;
  return { mac: `${base}mac.dmg`, windows: `${base}windows.exe` };
}

async function _exists(url, fetchImpl) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetchImpl(url, { method: 'HEAD', signal: ctl.signal, headers: { 'user-agent': 'QuickMind-Invites/1.0' } });
    return r.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

/**
 * The installers a company has today: { mac?, windows? }, each present only
 * when the host answers for it. Remembered for ten minutes, so a batch of
 * invitations asks once.
 */
async function availableDownloads(companyId, { fetchImpl = fetch, env = process.env, now = Date.now } = {}) {
  const urls = downloadUrls(companyId, env);
  if (!urls) return {};
  const hit = _cache.get(urls.mac);
  if (hit && now() - hit.at < CACHE_MS) return hit.value;
  const [mac, windows] = await Promise.all([_exists(urls.mac, fetchImpl), _exists(urls.windows, fetchImpl)]);
  const value = { ...(mac ? { mac: urls.mac } : {}), ...(windows ? { windows: urls.windows } : {}) };
  _cache.set(urls.mac, { at: now(), value });
  return value;
}

function _clearCache() { _latest.clear(); _cache.clear(); }

/**
 * The newest version a company's builds have published (the higher of its
 * Windows and Mac feeds' latest.yml / latest-mac.yml), or null when neither
 * answers. Remembered ten minutes. The activity console compares each
 * person's app to it.
 */
const _latest = new Map();   // company id → { at, value }
function _yamlVersion(text) {
  const m = /^version:\s*['"]?(\d+(?:\.\d+){1,3})['"]?\s*$/m.exec(String(text || ''));
  return m ? m[1] : null;
}
async function _fetchText(url, fetchImpl) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetchImpl(url, { signal: ctl.signal, headers: { 'user-agent': 'QuickMind-Activity/1.0' } });
    return r.ok ? await r.text() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}
async function latestVersion(companyId, { fetchImpl = fetch, env = process.env, now = Date.now } = {}) {
  const id = String(companyId || '').toLowerCase();
  if (!UUID_RE.test(id)) return null;
  const hit = _latest.get(id);
  if (hit && now() - hit.at < CACHE_MS) return hit.value;
  const base = `${host(env)}companies/${id}/`;
  const [win, mac] = await Promise.all([_fetchText(`${base}latest.yml`, fetchImpl), _fetchText(`${base}latest-mac.yml`, fetchImpl)]);
  const versions = [_yamlVersion(win), _yamlVersion(mac)].filter(Boolean);
  const cmp = (a, b) => { const pa = a.split('.').map(Number); const pb = b.split('.').map(Number); for (let i = 0; i < 4; i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; } return 0; };
  const value = versions.sort(cmp).pop() || null;
  _latest.set(id, { at: now(), value });
  return value;
}

module.exports = {
  latestVersion, _yamlVersion, downloadUrls, availableDownloads, host, _clearCache };
