/**
 * Insights' app lists wear the apps' icons (2026-10-25: "where it says where
 * your words go, can we actually add the app icons?" — "also here", the
 * commands tab's "Where you ask").
 *
 * The lists count by app NAME (stats.js appWords/appCmds), so they drew
 * monograms. lib/appIconLookup.js resolves a name to the icon the rest of the
 * app shows for it — the chip's own, the Mac app bundle, a site's favicon —
 * and ipc/insightsIcons.js answers the page, which fills the tiles in after
 * drawing. The lookup's pure parts and its resolver run here for real with
 * fake I/O; the wiring is pinned by source.
 *
 * The first build showed placeholders (same day: Claude and Messages the
 * generic white app icon, Safari a document, Gmail Google's "G", Code a
 * monogram). Four causes, each pinned below or in mac-app-icon.test.js:
 * app.getFileIcon answers for a file's TYPE on macOS and was the resolver's
 * first source; a browser chip's icon is the TAB's favicon, which the name
 * match took for the browser's; the Gmail hint pointed at gmail.com, whose
 * favicon is the G; Spotlight was scoped to a ~/Applications that was not
 * there. Nothing here names an icon: every one is read from the Mac or the
 * site at run time.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import { cleanAppName } from '../stats.js';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.join(D, ...p), 'utf8');
const L = require(path.join(D, 'lib', 'appIconLookup.js'));
const { domainFromTitle } = require(path.join(D, 'lib', 'titleDomainHints.js'));

describe('the pure parts', () => {
  it('names a path by its app: bundle, exe or bare', () => {
    expect(L.keyName('/Applications/Visual Studio Code.app')).toBe('visual studio code');
    expect(L.keyName('/Applications/Safari.app/')).toBe('safari');
    expect(L.keyName('C:\\Users\\sami\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe')).toBe('code');
    expect(L.keyName('Messages')).toBe('messages');
  });

  it('names the app a window title is about exactly as the stats do, so a title lands on the name the page shows', () => {
    const titles = [
      'Inbox (3) - sami@example.com - Gmail', 'atlas-canvas.js — QuickMind — Code', 'Messages', 'Some video - YouTube',
      'no-separator-here', '  padded  ', '', null, undefined, `A - ${'x'.repeat(80)}`, 'a - b - c - d',
    ];
    for (const t of titles) expect(L.titleTail(t)).toBe(cleanAppName(t));
    expect(L.titleTail('Inbox (3) - sami@example.com - Gmail')).toBe('Gmail');
  });

  it('looks for a Mac app where apps live, and never treats a path as a name', () => {
    const c = L.macBundleCandidates('Messages', '/Users/sami');
    expect(c).toContain('/Applications/Messages.app');
    expect(c).toContain('/System/Applications/Messages.app');
    expect(c).toContain('/Users/sami/Applications/Messages.app');
    expect(L.macBundleCandidates('../Evil')).toEqual([]);
    expect(L.macBundleCandidates('a/b')).toEqual([]);
    expect(L.macBundleCandidates('')).toEqual([]);
  });

  it('asks Spotlight by bundle or display name, case-insensitive, and a title cannot break the query', () => {
    expect(L.mdfindQuery('Code')).toContain('kMDItemCFBundleName == "Code"c');
    expect(L.mdfindQuery('Code')).toContain('kMDItemDisplayName == "Code.app"c');
    expect(L.mdfindQuery('Say "hi" \\ there')).toContain('"Say hi  there"c');
    expect(L.mdfindQuery('')).toBe(null);
  });

  it('scopes Spotlight to the app folders that EXIST — a scope that is not there is left out, never passed', () => {
    const q = L.mdfindQuery('Code');
    const noHome = (p) => p !== '/Users/sami/Applications';
    expect(L.mdfindArgs(q, { home: '/Users/sami', exists: noHome })).toEqual(['-onlyin', '/Applications', '-onlyin', '/System/Applications', q]);
    expect(L.mdfindArgs(q, { home: '/Users/sami', exists: () => true })).toEqual(['-onlyin', '/Applications', '-onlyin', '/System/Applications', '-onlyin', '/Users/sami/Applications', q]);
    expect(L.mdfindArgs(q, { home: '/Users/sami', exists: () => { throw new Error('no fs'); } })).toEqual([q]);
    expect(L.mdfindArgs(null, { home: '/Users/sami' })).toBe(null);
  });

  it('finds the icon the chips already wear: a recent app by its names, its path\'s cache entry, or a cached path', () => {
    const iconPathOf = (p) => (p.match(/^(.+?\.app)/) || [])[1] || p;
    const code = { appName: 'Code', name: 'Code', displayName: 'atlas-canvas.js — QuickMind', exePath: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron' };
    expect(L.knownIcon('Code', { recentApps: [{ ...code, iconDataUrl: 'data:a' }], iconPathOf })).toEqual({ dataUrl: 'data:a', source: 'recent' });
    expect(L.knownIcon('code', { recentApps: [code], iconCache: { '/Applications/Visual Studio Code.app': 'data:b' }, iconPathOf })).toEqual({ dataUrl: 'data:b', source: 'recent-cache' });
    expect(L.knownIcon('Code', { iconCache: { 'C:\\Programs\\Microsoft VS Code\\Code.exe': 'data:c' } })).toEqual({ dataUrl: 'data:c', source: 'cache' });
    // A regular app's window title says nothing about which app it is (VS Code's names the workspace).
    expect(L.knownIcon('QuickMind', { recentApps: [{ ...code, iconDataUrl: 'data:a' }], iconPathOf })).toBe(null);
    expect(L.knownIcon('Nothing', { recentApps: [code], iconCache: { '/Applications/Safari.app': 'data:s' } })).toBe(null);
    expect(L.knownIcon('', {})).toBe(null);
  });

  it('a browser chip wears the TAB\'s favicon: the browser gets its own icon from the cache, the site gets the favicon fetched for its title', () => {
    const iconPathOf = (p) => (p.match(/^(.+?\.app)/) || [])[1] || p;
    const title = 'Inbox (3) - sami@example.com - Gmail';
    const safari = { appName: 'Safari', name: 'Safari', displayName: title, tabTitle: title, exePath: '/Applications/Safari.app', iconDataUrl: 'data:gmail-favicon', faviconFor: title };
    const cache = { '/Applications/Safari.app': 'data:safari' };
    // Safari's row: the compass — never the favicon the chip happens to wear (the first build showed a page's icon for Safari).
    expect(L.knownIcon('Safari', { recentApps: [safari], iconCache: cache, iconPathOf })).toEqual({ dataUrl: 'data:safari', source: 'recent-cache' });
    expect(L.knownIcon('Safari', { recentApps: [safari], iconCache: {}, iconPathOf })).toBe(null);
    // Gmail's row: the favicon, because it was fetched for a title that names Gmail.
    expect(L.knownIcon('Gmail', { recentApps: [safari], iconCache: cache, iconPathOf })).toEqual({ dataUrl: 'data:gmail-favicon', source: 'tab' });
    // The chip has moved to another tab and its favicon has not landed: the icon it wears is still Gmail's, not YouTube's.
    const moved = { ...safari, displayName: 'Some video - YouTube', tabTitle: 'Some video - YouTube' };
    expect(L.knownIcon('YouTube', { recentApps: [moved], iconCache: cache, iconPathOf })).toBe(null);
    expect(L.knownIcon('Gmail', { recentApps: [moved], iconCache: cache, iconPathOf })).toEqual({ dataUrl: 'data:gmail-favicon', source: 'tab' });
    // A favicon whose title is unknown answers for no site.
    expect(L.knownIcon('Gmail', { recentApps: [{ ...safari, faviconFor: null }], iconCache: cache, iconPathOf })).toBe(null);
    // Windows browser entries carry no appName; the name is the browser's.
    const exe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const chrome = { appName: null, name: 'Chrome', displayName: 'Notes - Notion', tabTitle: 'Notes - Notion', exePath: exe, iconDataUrl: 'data:notion', faviconFor: 'Notes - Notion' };
    expect(L.knownIcon('Chrome', { recentApps: [chrome], iconCache: { [exe]: 'data:chrome' } })).toEqual({ dataUrl: 'data:chrome', source: 'recent-cache' });
    expect(L.knownIcon('Notion', { recentApps: [chrome] })).toEqual({ dataUrl: 'data:notion', source: 'tab' });
  });

  it('knows the sites behind the names the lists show — Gmail where its tabs live, not the redirect host whose favicon is Google\'s G', () => {
    expect(domainFromTitle('Gmail')).toBe('mail.google.com');
    expect(domainFromTitle('Inbox (3) - sami@example.com - Gmail')).toBe('mail.google.com');
    expect(domainFromTitle('Claude')).toBe('claude.ai');
    expect(domainFromTitle('Messages')).toBe(null);
  });
});

describe('the resolver', () => {
  const deps = (over = {}) => ({
    platform: 'darwin',
    home: '/Users/sami',
    known: vi.fn(async () => ({ recentApps: [], iconCache: {} })),
    exists: vi.fn(async (p) => p === '/System/Applications/Messages.app'),
    mdfind: vi.fn(async (q) => (q.includes('"Code"') ? ['/Applications/Visual Studio Code.app'] : [])),
    appIcon: vi.fn(async (p) => (p.endsWith('.app') ? `data:icon-of-${path.basename(p, '.app')}` : null)),
    domainFor: domainFromTitle,
    favicon: vi.fn(async (domain) => `data:favicon-of-${domain}`),
    ownIcon: vi.fn(async () => 'data:quickmind'),
    ...over,
  });

  it('a Mac app in its folder, by name, through the verifying icon reader', async () => {
    const d = deps();
    const r = L.createResolver(d);
    expect(await r.resolve('Messages')).toEqual({ dataUrl: 'data:icon-of-Messages', source: 'bundle' });
    expect(d.mdfind).not.toHaveBeenCalled();
    expect(d.favicon).not.toHaveBeenCalled();
  });

  it('an app whose bundle is not called by its name: Spotlight ("Code" → Visual Studio Code.app)', async () => {
    const d = deps();
    const r = L.createResolver(d);
    expect(await r.resolve('Code')).toEqual({ dataUrl: 'data:icon-of-Visual Studio Code', source: 'spotlight' });
    expect(d.mdfind).toHaveBeenCalledTimes(1);
  });

  it('a site, not an app: its favicon ("Gmail", from mail.google.com)', async () => {
    const d = deps();
    const r = L.createResolver(d);
    expect(await r.resolve('Gmail')).toEqual({ dataUrl: 'data:favicon-of-mail.google.com', source: 'favicon' });
  });

  it('what the chips already hold comes first, before any disk or network', async () => {
    const d = deps({ known: vi.fn(async () => ({ recentApps: [{ name: 'Messages', iconDataUrl: 'data:chip' }], iconCache: {} })) });
    const r = L.createResolver(d);
    expect(await r.resolve('Messages')).toEqual({ dataUrl: 'data:chip', source: 'recent' });
    expect(d.exists).not.toHaveBeenCalled();
  });

  it('a bundle whose icon cannot be verified is a miss on that source, not a placeholder — the next source is asked', async () => {
    // resolveMacAppIcon answers null for what it cannot verify; the lookup must
    // carry on (Spotlight, then the site) rather than show nothing or a square.
    const d = deps({ appIcon: vi.fn(async (p) => (p.includes('Messages') ? null : `data:icon-of-${path.basename(p, '.app')}`)) });
    const r = L.createResolver(d);
    expect(await r.resolve('Messages')).toBe(null);
    expect(d.mdfind).toHaveBeenCalledTimes(1);
    expect(await r.resolve('Code')).toEqual({ dataUrl: 'data:icon-of-Visual Studio Code', source: 'spotlight' });
  });

  it('QuickMind is its own icon', async () => {
    const d = deps();
    expect(await L.createResolver(d).resolve('QuickMind')).toEqual({ dataUrl: 'data:quickmind', source: 'own' });
    expect(d.known).not.toHaveBeenCalled();
  });

  it('on Windows there is no bundle to look for; the caches and a favicon remain', async () => {
    const d = deps({ platform: 'win32' });
    const r = L.createResolver(d);
    expect(await r.resolve('Messages')).toBe(null);
    expect(d.exists).not.toHaveBeenCalled();
    expect(d.mdfind).not.toHaveBeenCalled();
    expect(await r.resolve('Gmail')).toEqual({ dataUrl: 'data:favicon-of-mail.google.com', source: 'favicon' });
  });

  it('answers once per name — a hit for the process, a miss for ten minutes — and a failing dependency is a miss, not a throw', async () => {
    let t = 0;
    const d = deps({ favicon: vi.fn(async () => { throw new Error('offline'); }), now: () => t });
    const r = L.createResolver(d);
    expect(await r.resolve('Gmail')).toBe(null);
    expect(await r.resolve('Gmail')).toBe(null);
    expect(d.favicon).toHaveBeenCalledTimes(1);
    t = L.MISS_TTL_MS + 1;
    expect(await r.resolve('Gmail')).toBe(null);
    expect(d.favicon).toHaveBeenCalledTimes(2);     // a site that was offline is asked again later
    await r.resolve('Messages'); t += L.MISS_TTL_MS + 1; await r.resolve('Messages');
    expect(d.appIcon).toHaveBeenCalledTimes(1);     // a hit is kept
    // Two asks while one lookup runs share it: one Spotlight call for the pair.
    const before = d.mdfind.mock.calls.length;
    const both = await Promise.all([r.resolve('Code'), r.resolve('Code')]);
    expect(both[0]).toEqual({ dataUrl: 'data:icon-of-Visual Studio Code', source: 'spotlight' });
    expect(both[1]).toBe(both[0]);
    expect(d.mdfind).toHaveBeenCalledTimes(before + 1);
  });

  it('resolveMany: only the ones found, by the name as given, deduplicated and capped', async () => {
    const r = L.createResolver(deps());
    const out = await r.resolveMany(['Messages', 'Messages', ' Gmail ', 'Nothing Here', '', null]);
    expect(out).toEqual({ Messages: 'data:icon-of-Messages', Gmail: 'data:favicon-of-mail.google.com' });
    const many = await r.resolveMany(Array.from({ length: 30 }, (_, i) => `App${i}`), 3);
    expect(Object.keys(many)).toEqual([]);   // none exist; and only three were asked
  });
});

describe('the wiring', () => {
  it('the page draws monograms with the name on the tile, in BOTH lists, then fills the icons in', () => {
    const view = read('src', 'overlay', 'insights-view.js');
    // escA, not esc: the name lands in an attribute, and esc leaves quotes alone.
    expect(view).toMatch(/const appTile = \(name\) => `<span class="qi-app__tile" data-app="\$\{escA\(name\)\}" aria-hidden="true">\$\{monogram\(name\)\}<\/span>`;/);
    expect((view.match(/\$\{appTile\(a\.name\)\}/g) || []).length).toBe(2);   // Where your words go, Where you ask
    const page = read('src', 'overlay', 'insights.js');
    expect(page).toMatch(/function _draw\(model\) \{[\s\S]*?_fillAppIcons\(\);\n\}/);
    expect(page).toMatch(/window\.electronAPI\.insightsAppIcons\?\.\(names\)/);
    expect(page).toMatch(/if \(typeof src !== 'string' \|\| !\/\^data:image\\\/\/\.test\(src\)\) continue;/);
    expect(page).toMatch(/t\.classList\.add\('qi-app__tile--icon'\);/);
    expect(read('preload.js')).toMatch(/insightsAppIcons: \(names\) => ipcRenderer\.invoke\("insights:app-icons", names\)/);
    expect(read('main.js')).toMatch(/require\('\.\/ipc\/insightsIcons'\)\.register\(\)/);
    const css = read('css', 'overlay', '27-insights.css');
    expect(css).toMatch(/\.qi-app__tile--icon \{ background: transparent; \}/);
    expect(css).toMatch(/\.qi-app__tile--icon img \{[^}]*width: 28px; height: 28px;/);
  });

  it('main answers from the same icons the chips use, bounded, with Spotlight scoped by the tested helper', () => {
    const ipc = read('ipc', 'insightsIcons.js');
    expect(ipc).toMatch(/ipcMain\.handle\('insights:app-icons'/);
    expect(ipc).toMatch(/resolveMacAppIcon\(p\)/);
    expect(ipc).toMatch(/domainFromTitle\(n\)/);
    expect(ipc).toMatch(/fetchFavicon\(`https:\/\/\$\{domain\}\/`\)/);
    expect(ipc).toMatch(/iconPathOf: ft\.getIconPath/);
    expect(ipc).toMatch(/mdfindArgs\(query, \{ home: os\.homedir\(\), exists: \(p\) => fs\.existsSync\(p\) \}\)/);
    expect(ipc).toMatch(/const MDFIND = '\/usr\/bin\/mdfind';/);
    expect(ipc).toMatch(/execFile\(MDFIND, args, \{ timeout: 2000/);
    expect(ipc).not.toMatch(/'-onlyin'/);   // the scope is the helper's, tested above, not a list kept here
    const ft = read('lib', 'focusTracker.js');
    const exportsBlock = ft.slice(ft.indexOf('module.exports = {'));
    expect(exportsBlock).toMatch(/getIconPath,/);
    expect(exportsBlock).toMatch(/fetchFavicon,/);
  });

  it('a browser chip records which title its favicon was fetched for, on both platforms', () => {
    const ft = read('lib', 'focusTracker.js');
    for (const fn of ['_fetchAndApplyFaviconMac', '_fetchAndApplyFaviconWin']) {
      const start = ft.indexOf(`function ${fn}(`);
      expect(start).toBeGreaterThan(0);
      const body = ft.slice(start, ft.indexOf('\n}\n', start));
      // Taken BEFORE the lookup: by the time the download lands the chip may name another tab.
      expect(body).toMatch(/const forTitle = state\.recentApps\.find\(a => a\.id === chipId\)\?\.tabTitle \|\| null;/);
      expect(body.indexOf('const forTitle')).toBeLessThan(body.indexOf('fetchFavicon('));
      expect(body).toMatch(/chip\.faviconFor = forTitle;/);
    }
  });
});
