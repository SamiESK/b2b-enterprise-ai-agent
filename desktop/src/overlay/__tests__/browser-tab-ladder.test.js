import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const { tabTitlesMatch, MIN_PREFIX } = require_(path.join(D, 'lib/tabTitleMatch.js'));

const CTX = read('lib/commandContext.js');
const WIN = read('lib/winCapture.js');
const GATE = read('lib/activeTabGate.js');

/**
 * THE BROWSER TAB LADDER.
 *
 * Selecting a Chrome tab in the picker used to send the model its title and URL
 * and an instruction NOT to infer the content — on Windows, for every tab,
 * always. The reasoning was sound and the conclusion was too broad: reading a
 * tab normally means ACTIVATING it, which flips the user's browser around, so
 * the switch was ruled out. "Don't switch" then got read as "don't read".
 *
 * Two rungs get a tab's real text while touching nothing:
 *   1. A tab that is ALREADY frontmost is its window's content — read the
 *      window, no targeting, no switch.
 *   2. Any other tab is read by FETCHING ITS URL. The tab poller already had
 *      the URL and lib/urlFetch.js already turned URLs into text; the two were
 *      never introduced.
 *
 * macOS is deliberately untouched: extractTextMac already reads each tab
 * directly by title via AppleScript, with no switching at all.
 */

describe('deciding whether a tab is already frontmost', () => {
  it('accepts the identical title', () => {
    expect(tabTitlesMatch('Apply to YC | Y Combinator', 'Apply to YC | Y Combinator')).toBe(true);
  });

  it('sees through an unread badge', () => {
    // The window title carries it, the poller's cached copy does not.
    expect(tabTitlesMatch('(2) Inbox — Gmail', 'Inbox — Gmail')).toBe(true);
    expect(tabTitlesMatch('(14) Slack | general', 'Slack | general')).toBe(true);
  });

  it('sees through truncation on either side', () => {
    expect(tabTitlesMatch('Apply to YC | Y Combi', 'Apply to YC | Y Combinator')).toBe(true);
    expect(tabTitlesMatch('Apply to YC | Y Combinator', 'Apply to YC | Y Combi')).toBe(true);
  });

  it('is case- and whitespace-insensitive', () => {
    expect(tabTitlesMatch('  APPLY TO YC | Y COMBINATOR ', 'apply to yc | y combinator')).toBe(true);
  });

  it('refuses two different pages', () => {
    expect(tabTitlesMatch('Home - Google Drive', 'Apply to YC | Y Combinator')).toBe(false);
  });

  it('refuses a near-collision rather than guessing', () => {
    // A FALSE POSITIVE IS THE EXPENSIVE ONE: it reads the wrong tab and
    // presents another page's text as the answer, confidently.
    expect(tabTitlesMatch('Google Drive', 'Google Docs')).toBe(false);
    expect(tabTitlesMatch('Untitled document', 'Untitled spreadsheet')).toBe(false);
    // a long shared START is not the same page (was: first 24 chars compared)
    expect(tabTitlesMatch('Bank of America Statement - January 2026.pdf', 'Bank of America Statement - February 2026.pdf')).toBe(false);
    expect(tabTitlesMatch('Re: Contract renewal for Acme Corp - me@x.com - Gmail', 'Re: Contract renewal for Globex - me@x.com - Gmail')).toBe(false);
  });

  it('a cut-off copy with an ellipsis is still the same tab', () => {
    expect(tabTitlesMatch('Apply to YC | Y Combi…', 'Apply to YC | Y Combinator')).toBe(true);
    expect(tabTitlesMatch('Apply to YC | Y Combinator', 'Apply to YC | Y Combi...')).toBe(true);
  });

  it('refuses titles too short to be evidence', () => {
    expect(tabTitlesMatch('Docs', 'Drive')).toBe(false);
    expect(tabTitlesMatch('Mail', 'Maps')).toBe(false);
    expect(MIN_PREFIX).toBeGreaterThanOrEqual(8);
  });

  it('refuses when either side is missing', () => {
    // A window with no title, or a tab the poller never cached.
    for (const [a, b] of [[null, 'x'], ['x', null], [undefined, undefined], ['', 'y'], ['  ', 'y']]) {
      expect(tabTitlesMatch(a, b)).toBe(false);
    }
  });

  it('survives non-string input without throwing', () => {
    expect(() => tabTitlesMatch(42, {})).not.toThrow();
    expect(tabTitlesMatch(42, {})).toBe(false);
  });
});

describe('rung 1 — read a frontmost tab in place', () => {
  it('knows which tab each browser window is showing', () => {
    expect(WIN).toMatch(/function getActiveTabTitles\(\)/);
    expect(WIN).toMatch(/getActiveTabTitles,/);           // exported
    // The suffix list lives in lib/activeTabGate.js now, shared with the
    // active-tab guard in pdfExtract — winCapture strips through it.
    expect(GATE).toMatch(/const BROWSER_TITLE_SUFFIXES = \[/);
    expect(WIN).toMatch(/stripBrowserSuffix\(w\.title\)/);
  });

  it('does not keep a second copy of the suffix list', () => {
    // The screenshot path's restore logic needs the same answer; it now asks
    // the same function instead of carrying its own closure.
    expect(WIN).toMatch(/_winTitleMap = getActiveTabTitles\(\)/);
    expect((WIN.match(/' - Google Chrome'/g) || []).length + (GATE.match(/' - Google Chrome'/g) || []).length).toBe(1);
  });

  it('omits tabTitle so nothing can switch', () => {
    // THE WHOLE MECHANISM. winCapture targets (and therefore switches to) a tab
    // only when its spec carries a tabTitle — runExtractBatch builds
    // `${hwnd}|${tabTitle}` for the helper. Leaving it off makes this an
    // ordinary window read, and a browser window IS its active tab.
    expect(CTX).toMatch(/nonBrowserSpecs\.push\(\{ hwnd: t\.hwnd, tabTitle: '', displayName: t\.displayName, isBrowserTab: true, _tab: t \}\)/);
    expect(WIN).toMatch(/if \(s\.tabTitle\) return `\$\{s\.hwnd\}\|\$\{s\.tabTitle\}`/);
  });

  it('keeps a frontmost tab out of the non-browser screenshot list', () => {
    // isBrowserTab stays true, so a failed read drops to the URL rung first.
    // Its window is pictured only after that (PICTURES), and it is never in
    // the list voice screenshots itself (failedNonBrowser).
    expect(CTX).toMatch(/failedNonBrowser = \(failedSpecs \|\| \[\]\)\.filter\(s => !s\.isBrowserTab\);/);
  });

  it('does not lose a frontmost tab whose read failed: URL rung, and remembered as on screen', () => {
    expect(CTX).toMatch(/for \(const _s of \(failedSpecs \|\| \[\]\)\) if \(_s\._tab\) \{ _urlTabs\.push\(_s\._tab\); _shownUnread\.push\(_s\._tab\); \}/);
  });

  it('sends every tab down the URL rung if the check itself fails', () => {
    // Never strand tabs because a window enumeration threw.
    expect(CTX).toMatch(/_urlTabs = browserTabs\.slice\(\);/);
  });
});

describe('rung 2 — read the rest by fetching their URLs', () => {
  it('uses the fetcher that already existed', () => {
    expect(CTX).toMatch(/const \{ fetchUrlAsText \} = require\('\.\/urlFetch'\);/);
    // The tab record now carries what the fetch needs.
    expect(CTX).toMatch(/browserTabs\.push\(\{\s*\n\s*displayName, hwnd: a\.hwnd, tabTitle,/);
  });

  it('fetches in parallel and survives individual failures', () => {
    // One dead URL must not lose the other tabs.
    expect(CTX).toMatch(/await Promise\.all\(_fetchable\.map\(t =>/);
    expect(CTX).toMatch(/\.catch\(err => \{ console\.log\(`\[QM tabfetch\]/);
  });

  it('caps how many pages one command can pull', () => {
    expect(CTX).toMatch(/const MAX_TAB_URL_FETCH = \d+;/);
    expect(CTX).toMatch(/\.slice\(0, MAX_TAB_URL_FETCH\)/);
  });

  it('skips tabs with no resolved URL rather than fetching nothing (and Google editors: a sign-in page)', () => {
    expect(CTX).toMatch(/_urlTabs\.filter\(t => t\.url && !canvasEditorKind\(t\.url, t\.tabTitle\)\)/);
  });

  it('labels the page so the model knows which tab it is', () => {
    expect(CTX).toMatch(/\[Web page — \$\{r\.t\.displayName\} \(\$\{r\.t\.url\}\)\]/);
  });
});

describe('rung 3 — the honest fallback, now narrowed', () => {
  it('still tells the model plainly when content was not read', () => {
    expect(CTX).toMatch(/ONLY the tab title and URL are available; the page content was NOT read/);
    expect(CTX).toMatch(/Do NOT invent or infer what the page contains/);
  });

  it('applies only to the tabs neither rung could read', () => {
    // This is the fix. It used to be every browser tab, unconditionally.
    // A tab on screen that went out as a picture of its window is not one of
    // them either (pinned-tab-on-screen.test.js).
    expect(CTX).toMatch(/const _unread = _urlTabs\.filter\(t => !_readViaUrl\.has\(t\) && !_pictured\.has\(t\)\);/);
    expect(CTX).toMatch(/if \(_unread\.length > 0\) \{/);
    expect(CTX).not.toMatch(/if \(browserTabs\.length > 0\) \{[\s\S]{0,200}ONLY the tab title and URL/);
  });

  it('no longer claims tabs are never read', () => {
    expect(CTX).not.toMatch(/Browser tabs are NEVER switched\/activated to read their content/);
    expect(CTX).not.toMatch(/Browser tabs sent as title\+URL \(no switch\)/);
  });
});

describe('what must NOT have changed', () => {
  it('a selected tab is still never switched to', () => {
    // The entire premise. If a tabTitle ever reappears on a spec built here,
    // the browser starts flipping tabs under the user again.
    // The ladder is readExplicitAppsWin now — shared by the typed AND voice paths.
    const win32 = CTX.slice(CTX.indexOf('async function readExplicitAppsWin'), CTX.indexOf('async function resolveCommandContext'));
    expect(win32).not.toMatch(/activateTab/);
    const pushes = win32.match(/nonBrowserSpecs\.push\(\{[^}]*\}\)/g) || [];
    expect(pushes.length).toBeGreaterThan(0);
    for (const p of pushes) expect(p, `spec carries a tabTitle: ${p}`).toMatch(/tabTitle: ''/);
  });

  it('macOS keeps reading tabs directly', () => {
    // extractTextMac reads each tab by title over AppleScript with no
    // switching — strictly better than either Windows rung, and untouched.
    const mac = read('lib/macCapture.js');
    expect(mac).toMatch(/async function _extractTabByTitleMac/);
    expect(mac).toMatch(/no switching the active\s*\n?\s*\*? ?tab, no focus steal/);
    const darwin = CTX.slice(CTX.indexOf("} else if (process.platform === 'darwin')"));
    expect(darwin).toMatch(/extractTextMac\(specs, \{ command \}\)/);
    // …and its specs still carry tabTitle, which is how the direct read targets
    // the right tab.
    expect(darwin).toMatch(/tabTitle: a\.tabTitle \|\| ''/);
  });

  it('non-browser windows still read then screenshot', () => {
    // In the same stitched capture as an on-screen tab nothing could read.
    expect(CTX).toMatch(/captureAppWindowsByHwnds\(\[\s*\.\.\.failed,/);
  });
});
