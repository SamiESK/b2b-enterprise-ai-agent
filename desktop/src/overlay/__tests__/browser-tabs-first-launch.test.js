import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const STRIP = read('ipc', 'strip.js');
const FT = read('lib', 'focusTracker.js');

describe('the tab list does not wait for favicons', () => {
  const h = STRIP.slice(STRIP.indexOf("ipcMain.handle('app-context:get-browser-tabs'"), STRIP.indexOf('return _fetchBrowserTabsWin(hwnd);'));

  it('answers within a short budget, whatever the favicons are doing', () => {
    expect(STRIP).toMatch(/const FAVICON_BUDGET_MS = \d+;/);
    const budget = Number(STRIP.match(/const FAVICON_BUDGET_MS = (\d+);/)[1]);
    expect(budget).toBeLessThanOrEqual(500);
    expect(h).toContain('await Promise.race([pending, new Promise((r) => setTimeout(r, FAVICON_BUDGET_MS))]);');
    expect(h).not.toMatch(/await Promise\.all\(tabs\.map/);
  });

  it('both pickers draw an icon from the tab’s domain when no favicon came back yet', () => {
    for (const f of [['src', 'overlay', 'context-picker.js'], ['src', 'strip', 'app-context.js']]) {
      expect(read(...f), f.join('/')).toContain('https://www.google.com/s2/favicons?domain=${new URL(tab.url).hostname}&sz=128');
    }
  });
});

describe('every open browser is warmed at launch', () => {
  const w = FT.slice(FT.indexOf('async function warmupMacIconCache'), FT.indexOf('return macApps.length;'));

  it('asks each browser for its tabs, not just the first', () => {
    expect(w).toContain('for (const b of browsers) {');
    expect(w).toContain('await getBrowserTabsMac(b.appName)');
    expect(w).not.toContain('getBrowserTabsMac(browsers[0].appName)');
  });

  it('fills the favicon cache so the picker’s first open has them', () => {
    expect(w).toContain('fetchFavicon(t.url)');
  });

  it('does not hold up the rest of the warmup', () => {
    expect(w).toMatch(/\(async \(\) => \{[\s\S]{0,120}for \(const b of browsers\)/);
    expect(w).toContain('})().catch(() => {});');
  });
});

describe('reading a selected tab that is not on screen', () => {
  const MC = read('lib', 'macCapture.js');
  const fn = MC.slice(MC.indexOf('async function _extractBrowserTextMac'), MC.indexOf('async function extractTextMac'));

  it('tries the tab’s own text first, then its address, before anything on screen', () => {
    const byTitle = fn.indexOf('_extractTabByTitleMac(appName, tabTitle, charLimit)');
    const byUrl = fn.indexOf("require('./urlFetch').fetchUrlAsText(url)");
    const ax = fn.indexOf('_extractAXTextMac(appName, charLimit)', byTitle);
    expect(byTitle).toBeGreaterThan(-1);
    expect(byUrl).toBeGreaterThan(byTitle);
    expect(ax).toBeGreaterThan(byUrl);
  });

  it('reads the screen only when the selected tab IS the one showing', () => {
    expect(fn).toContain("visible = !!active && require('./tabTitleMatch').tabTitlesMatch(active, tabTitle);");
    expect(fn).toMatch(/if \(visible\) \{\s*const ax = await _extractAXTextMac/);
    expect(fn).toContain('return { text, hasBody: hasBody && !(jsOff && fetched), visible, jsOff };');
  });

  it('never screenshots a background tab (the screenshot would show a different page)', () => {
    const ex = MC.slice(MC.indexOf('async function extractTextMac'), MC.indexOf("if (blocks.length === 0) return { text: null, failedSpecs: specs.slice() };"));
    expect(ex).toContain('if (!hasBody && visible !== false) failedSpecs.push(spec);');
    expect(ex).toMatch(/\} else if \(visible === false\) \{\s*blocks\.push\(`\[\$\{label\}\]\\n\$\{NO_PAGE_TEXT_NOTE\}`\);/);
  });

  it('Chrome’s reading setting is offered at launch, not after a failed read', () => {
    const w = FT.slice(FT.indexOf('async function warmupMacIconCache'), FT.indexOf('return macApps.length;'));
    expect(w).toContain('if (tabs.length) await ensureChromeJSFromAE(b.appName).catch(() => {});');
    expect(MC).toContain('ensureChromeJSFromAE: _ensureChromeJSFromAE,');
  });

  it('Safari needs no setting: its native tab text is read first', () => {
    const t = MC.slice(MC.indexOf('async function _extractTabByTitleMac'), MC.indexOf('async function _extractBrowserTextMac'));
    expect(t).toContain('set b to (text of t)');
  });
});
