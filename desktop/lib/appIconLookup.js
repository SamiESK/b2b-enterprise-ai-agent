'use strict';

/**
 * appIconLookup.js — an icon for an app NAME.
 *
 * Insights' "Where your words go" and "Where you ask" count words and commands
 * by the app the user was in (src/overlay/stats.js appWords/appCmds), and the
 * app is a NAME — "Safari", "Code", "Gmail", "Messages" — because that is all
 * the history carries; the chips, by contrast, hold a live window and get its
 * icon from a path. So the lists wore monograms ("C", "S", "G"; 2026-10-25:
 * "can we actually add the app icons?"). This resolves a name to the icon the
 * rest of the app shows for it, in the order that is cheapest and most often
 * right:
 *
 *   1. what the focus tracker already holds — the recent apps and the
 *      exePath → icon cache it persists. An app's chip wears the app's icon;
 *      a BROWSER's chip wears the current tab's favicon, so for the browser
 *      only the cache (the bundle's icon) will do, and the favicon answers for
 *      the SITE whose title it was fetched for ("Inbox - … - Gmail" → Gmail);
 *   2. macOS: the app bundle by name in the usual folders, then a Spotlight
 *      lookup by bundle or display name (mdfind: no dialogs, bounded, scoped
 *      to the app folders that exist), each read through
 *      macCapture.resolveMacAppIcon — the bundle's own icon, or LaunchServices'
 *      answer for that bundle, verified; never the generic icon of the .app
 *      TYPE, which is what app.getFileIcon returns on macOS;
 *   3. a site the name is known for (titleDomainHints: "Gmail" →
 *      mail.google.com), through the favicon fetcher the browser-tab chips use.
 *
 * QuickMind itself is its own dock icon. The pure parts (the candidates, the
 * known-icon match, the title rule, the Spotlight query and arguments) are
 * exported for tests, and `createResolver` takes its I/O as dependencies so the
 * order and the caching are tested without Electron. Answers are cached per
 * name for the process; a miss for ten minutes, since one can be a site that
 * was briefly unreachable.
 */
const path = require('path');

const norm = (s) => String(s || '').trim().toLowerCase();

/** "/Applications/Visual Studio Code.app" → "visual studio code";
 *  "C:\…\Code.exe" → "code"; a bare name → itself, lowercased. */
function keyName(p) {
  const s = String(p || '').replace(/[\\/]+$/, '');
  const base = s.split(/[\\/]/).pop() || s;
  return norm(base.replace(/\.(app|exe)$/i, ''));
}

/**
 * The app a window title names, the way the stats name it: the last " - " or
 * " — " segment ("Inbox - sami@example.com - Gmail" → "Gmail"), the whole
 * title when there is none, at most 60 characters. The SAME rule as
 * src/overlay/stats.js cleanAppName — a test holds the two equal — so a title
 * here lands on the name the page shows. Pure.
 */
function titleTail(title) {
  if (!title) return '';
  const parts = String(title).split(/\s[—-]\s/).map((p) => p.trim()).filter(Boolean);
  return (parts.length > 1 ? parts[parts.length - 1] : String(title).trim()).slice(0, 60);
}

/** macOS: where an app called `name` usually lives. A name with a path
 *  separator in it is not an app's name and gets nothing. Pure. */
function macBundleCandidates(name, home) {
  const n = String(name || '').trim();
  if (!n || /[\\/:]/.test(n) || n.length > 80) return [];
  const dirs = ['/Applications', '/System/Applications', '/System/Applications/Utilities'];
  if (home) dirs.push(path.posix.join(home, 'Applications'));
  dirs.push('/System/Library/CoreServices');
  return dirs.map((d) => `${d}/${n}.app`);
}

/** macOS: the Spotlight query for an app whose bundle or display name is
 *  `name`, case-insensitive. Quotes and backslashes are dropped rather than
 *  escaped — no app is called that, and a window title must never be able to
 *  break the query. Pure. */
function mdfindQuery(name) {
  const n = String(name || '').replace(/["\\]/g, '').trim();
  if (!n) return null;
  return `kMDItemContentType == "com.apple.application-bundle" && (kMDItemCFBundleName == "${n}"c || kMDItemDisplayName == "${n}.app"c || kMDItemDisplayName == "${n}"c)`;
}

/** macOS: the folders apps are installed in, for Spotlight's scope. */
function macAppFolders(home) {
  const dirs = ['/Applications', '/System/Applications'];
  if (home) dirs.push(path.posix.join(home, 'Applications'));
  return dirs;
}

/**
 * macOS: mdfind's arguments for `query`, scoped to the app folders that EXIST.
 * Spotlight is given no scope it cannot open: a ~/Applications that is not
 * there (most Macs) made the whole search answer nothing. Pure given `exists`.
 */
function mdfindArgs(query, { home, exists = () => true } = {}) {
  if (!query) return null;
  const dirs = macAppFolders(home).filter((d) => { try { return !!exists(d); } catch { return false; } });
  return [...dirs.flatMap((d) => ['-onlyin', d]), query];
}

/**
 * The icon the app already shows for this name, if it has one. Pure.
 *
 *  - a recent app whose appName or name is the name: its chip's icon, or the
 *    cache entry for its path. For a BROWSER entry (one with a tabTitle) only
 *    the cache: its chip's icon is the current tab's favicon, which
 *    focusTracker swaps in once the page's icon lands;
 *  - a recent browser entry whose favicon was fetched for a title that names
 *    the site (faviconFor, the title at the time of the fetch): that favicon;
 *  - else a cache entry whose path ends in the name.
 */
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

/** How long a name that had no icon is believed before it is looked up again. */
const MISS_TTL_MS = 10 * 60 * 1000;

/**
 * The resolver. `deps`:
 *   platform        process.platform
 *   home            os.homedir()
 *   known()         → { recentApps, iconCache, iconPathOf }, read fresh per ask
 *   exists(p)       fs.existsSync
 *   mdfind(query)   → [bundlePath] (macOS; bounded; [] on any failure)
 *   appIcon(p)      → dataUrl | null (macOS: resolveMacAppIcon(p).dataUrl)
 *   domainFor(name) titleDomainHints.domainFromTitle
 *   favicon(domain) → dataUrl | null (focusTracker.fetchFavicon)
 *   ownIcon()       → dataUrl | null (QuickMind's own)
 *   now()           Date.now (tests)
 */
function createResolver(deps) {
  const d = deps || {};
  const now = typeof d.now === 'function' ? d.now : Date.now;
  const cache = new Map();   // name → { at, value: { dataUrl, source } | null }, or the lookup in flight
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
    if (c && typeof c.then === 'function') return c;           // a second ask while one runs shares it
    if (c && (c.value || now() - c.at < MISS_TTL_MS)) return c.value;
    const p = lookup(n).then(
      (value) => { cache.set(n, { at: now(), value }); return value; },
      () => { cache.set(n, { at: now(), value: null }); return null; },
    );
    cache.set(n, p);
    return p;
  }

  /** Several names at once, as the page asks; only the ones found, keyed by
   *  the name as given. At most `max` — the lists show five each. */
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
