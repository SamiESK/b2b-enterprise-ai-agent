'use strict';

const path = require('path');

const norm = (s) => String(s || '').trim().toLowerCase();

function keyName(p) {
  const s = String(p || '').replace(/[\\/]+$/, '');
  const base = s.split(/[\\/]/).pop() || s;
  return norm(base.replace(/\.(app|exe)$/i, ''));
}

function titleTail(title) {
  if (!title) return '';
  const parts = String(title).split(/\s[—-]\s/).map((p) => p.trim()).filter(Boolean);
  return (parts.length > 1 ? parts[parts.length - 1] : String(title).trim()).slice(0, 60);
}

function macBundleCandidates(name, home) {
  const n = String(name || '').trim();
  if (!n || /[\\/:]/.test(n) || n.length > 80) return [];
  const dirs = ['/Applications', '/System/Applications', '/System/Applications/Utilities'];
  if (home) dirs.push(path.posix.join(home, 'Applications'));
  dirs.push('/System/Library/CoreServices');
  return dirs.map((d) => `${d}/${n}.app`);
}

function mdfindQuery(name) {
  const n = String(name || '').replace(/["\\]/g, '').trim();
  if (!n) return null;
  return `kMDItemContentType == "com.apple.application-bundle" && (kMDItemCFBundleName == "${n}"c || kMDItemDisplayName == "${n}.app"c || kMDItemDisplayName == "${n}"c)`;
}

function macAppFolders(home) {
  const dirs = ['/Applications', '/System/Applications'];
  if (home) dirs.push(path.posix.join(home, 'Applications'));
  return dirs;
}

function mdfindArgs(query, { home, exists = () => true } = {}) {
  if (!query) return null;
  const dirs = macAppFolders(home).filter((d) => { try { return !!exists(d); } catch { return false; } });
  return [...dirs.flatMap((d) => ['-onlyin', d]), query];
}

function knownIcon(name, { recentApps = [], iconCache = {}, iconPathOf = (p) => p } = {}) {
  const key = norm(name);
  if (!key) return null;
  const cachedFor = (a) => (a.exePath && iconCache[iconPathOf(a.exePath)]) || null;
  for (const a of recentApps || []) {
    if (!a) continue;
    const browser = !!a.tabTitle;
    const isTheApp = [a.appName, a.name].filter(Boolean).map(norm).includes(key);
    if (isTheApp) {
      if (!browser && a.iconDataUrl) return { dataUrl: a.iconDataUrl, source: 'recent' };
      const c = cachedFor(a);
      if (c) return { dataUrl: c, source: 'recent-cache' };
      continue;
    }
    if (browser && a.iconDataUrl && a.faviconFor && norm(titleTail(a.faviconFor)) === key) {
      return { dataUrl: a.iconDataUrl, source: 'tab' };
    }
  }
  for (const [p, v] of Object.entries(iconCache || {})) {
    if (v && keyName(p) === key) return { dataUrl: v, source: 'cache' };
  }
  return null;
}

const MISS_TTL_MS = 10 * 60 * 1000;

function createResolver(deps) {
  const d = deps || {};
  const now = typeof d.now === 'function' ? d.now : Date.now;
  const cache = new Map();
  const safe = async (fn, fallback) => { try { return await fn(); } catch { return fallback; } };

  async function lookup(n) {
    if (norm(n) === 'quickmind' && d.ownIcon) {
      const u = await safe(() => d.ownIcon(), null);
      if (u) return { dataUrl: u, source: 'own' };
    }
    const k = d.known ? knownIcon(n, await safe(() => d.known(), {})) : null;
    if (k) return k;
    if (d.platform === 'darwin') {
      for (const b of macBundleCandidates(n, d.home)) {
        if (!(await safe(() => d.exists(b), false))) continue;
        const u = await safe(() => d.appIcon(b), null);
        if (u) return { dataUrl: u, source: 'bundle' };
      }
      const q = mdfindQuery(n);
      const found = q && d.mdfind ? await safe(() => d.mdfind(q), []) : [];
      for (const b of (found || []).slice(0, 3)) {
        const u = await safe(() => d.appIcon(b), null);
        if (u) return { dataUrl: u, source: 'spotlight' };
      }
    }
    const domain = d.domainFor ? d.domainFor(n) : null;
    if (domain && d.favicon) {
      const u = await safe(() => d.favicon(domain), null);
      if (u) return { dataUrl: u, source: 'favicon' };
    }
    return null;
  }

  async function resolve(name) {
    const n = String(name || '').trim();
    if (!n) return null;
    const c = cache.get(n);
    if (c && typeof c.then === 'function') return c;
    if (c && (c.value || now() - c.at < MISS_TTL_MS)) return c.value;
    const p = lookup(n).then(
      (value) => { cache.set(n, { at: now(), value }); return value; },
      () => { cache.set(n, { at: now(), value: null }); return null; },
    );
    cache.set(n, p);
    return p;
  }

  async function resolveMany(names, max = 12) {
    const list = [...new Set((Array.isArray(names) ? names : []).map((s) => String(s || '').trim()).filter(Boolean))].slice(0, max);
    const out = {};
    await Promise.all(list.map(async (n) => {
      const r = await resolve(n);
      if (r && r.dataUrl) out[n] = r.dataUrl;
    }));
    return out;
  }

  return { resolve, resolveMany };
}

module.exports = { keyName, titleTail, macBundleCandidates, mdfindQuery, macAppFolders, mdfindArgs, knownIcon, createResolver, MISS_TTL_MS };
