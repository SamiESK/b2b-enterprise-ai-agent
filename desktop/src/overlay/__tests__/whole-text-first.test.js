import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import path from 'path';

// WHOLE TEXT FIRST (2026-10-28, ADR 0032 addendum). "If I select a tab, it
// should read the entire text; a screenshot only when there is no text." The
// limits were: a Mac tab cut at 6,000–24,000 characters, the front window at
// 12,000, a Google Doc at 16,000 and a Sheet at 24,000; Windows at 15,000 in all,
// and past that only the part of the page on screen; a page read from its
// address at 30,000; then the command cut it all again to 16,000 (10,000 or
// 6,000 for a long command). Now one budget, lib/contextBudget.js, for every
// reader and every sender, and what is cut anyway says so.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const R = (rel) => require_.resolve(path.join(D, rel));
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const stub = (rel, exp) => { const id = R(rel); require_.cache[id] = { id, filename: id, loaded: true, exports: exp }; };
const fresh = (rel) => { const id = R(rel); delete require_.cache[id]; return require_(id); };

const B = require_(R('lib/contextBudget.js'));

describe('one budget (lib/contextBudget.js)', () => {
  it('a command carries up to 200,000 characters of screen text, whatever its length', () => {
    expect(B.SCREEN_TEXT_MAX).toBe(200_000);
    expect(B.screenContextBudget(10)).toBe(B.SCREEN_TEXT_MAX);
    expect(B.screenContextBudget(5000)).toBe(B.SCREEN_TEXT_MAX);
  });

  it('sources read together share it evenly, none below 20,000', () => {
    expect(B.perSourceLimit(1)).toBe(200_000);
    expect(B.perSourceLimit(4)).toBe(50_000);
    expect(B.perSourceLimit(10)).toBe(20_000);
    expect(B.perSourceLimit(30)).toBe(20_000);
    expect(B.perSourceLimit(0)).toBe(200_000);
    expect(B.perSourceLimit(undefined)).toBe(200_000);
  });

  it('text within the limit is untouched; past it, cut and said, with how much was left out', () => {
    expect(B.cutWithNote('abc', 3)).toBe('abc');
    expect(B.cutWithNote('abcdef', 3)).toBe('abc\n\n[… context truncated: 3 more characters were not included]');
    expect(B.cutWithNote('x'.repeat(1_234_567 + 10), 10)).toMatch(/\[… context truncated: 1,234,567 more characters were not included\]$/);
    expect(B.cutWithNote(null, 3)).toBe(null);
    expect(B.trimScreenContext({ images: [] })).toEqual({ images: [] });
    const page = 'p'.repeat(150_000);
    expect(B.trimScreenContext(page)).toBe(page);
  });

  it('the server still reads a cut document as not whole, and a whole one as whole', () => {
    const { screenTextComplete } = require_(path.join(D, '..', 'server', 'assistantCapabilities.js'));
    expect(screenTextComplete('d'.repeat(150_000))).toBe(true);
    expect(screenTextComplete(B.trimScreenContext('d'.repeat(B.SCREEN_TEXT_MAX + 1)))).toBe(false);
  });
});

describe('every reader reads to the budget, and says when it cuts', () => {
  const MAC = read('lib/macCapture.js');

  it('macOS: a tab or app gets its share; the window in front, a Google Doc and a Sheet get the whole budget', () => {
    expect(MAC).toMatch(/const charLimit {3}= perSourceLimit\(specs\.length\);/);
    expect(MAC).toMatch(/async function captureFrontmostTextMac\(charLimit = SCREEN_TEXT_MAX\)/);
    expect(MAC).toMatch(/async function captureFrontmostContextMac\(charLimit = SCREEN_TEXT_MAX, known = \{\}\)/);
    expect(MAC).toMatch(/const GDOC_MAX_CHARS = SCREEN_TEXT_MAX;/);
    expect(MAC).toMatch(/const GSHEET_MAX_CHARS = SCREEN_TEXT_MAX;/);
    // The bare hotkey path asks for the whole budget too.
    expect(read('lib/screenCapture.js')).toMatch(/mc\.captureFrontmostContextMac\(require\('\.\/contextBudget'\)\.SCREEN_TEXT_MAX, front/);
  });

  it('macOS: the Sheet export asks for up to the budget, still within 8 tabs and 5 s', () => {
    const { GSHEET_EXPORT_JS } = require_(R('lib/macCapture.js'));
    expect(GSHEET_EXPORT_JS).toContain('j<8&&total<200000&&Date.now()-t0<5000');
    expect(GSHEET_EXPORT_JS).not.toMatch(/total<30000/);
  });

  it('macOS: no cut is silent any more', () => {
    expect(MAC).not.toMatch(/\.slice\(0, charLimit\)/);
    expect((MAC.match(/cutWithNote\(/g) || []).length).toBeGreaterThanOrEqual(9);
  });

  it('the old numbers are gone from the readers', () => {
    expect(MAC).not.toMatch(/24000 \/ specs\.length|charLimit = 12000|GDOC_MAX_CHARS = 16000|GSHEET_MAX_CHARS = 24000/);
    expect(read('lib/winCapture.js')).not.toMatch(/15000 \/ specs\.length/);
  });

  it('a page read from its address, and a PDF, go whole up to the budget, cut with a note', () => {
    const URL = read('lib/urlFetch.js');
    expect(URL).toMatch(/const URL_CHAR_LIMIT = SCREEN_TEXT_MAX;/);
    expect(URL).toMatch(/return text\.length >= 100 \? cutWithNote\(text, URL_CHAR_LIMIT\) : null;/);
    const PDF = read('lib/pdfExtract.js');
    expect(PDF).toMatch(/const PDF_CHAR_LIMIT = SCREEN_TEXT_MAX;/);
    expect(PDF).toMatch(/return text\.length >= 50 \? cutWithNote\(text, PDF_CHAR_LIMIT\) : null;/);
  });
});

// The real Windows reader, with only the native helper and the window list faked.
describe('Windows asks the helper for the whole page', () => {
  const realPlatform = process.platform;
  const setPlatform = (p) => Object.defineProperty(process, 'platform', { value: p, configurable: true });
  const E = { screen: {}, nativeImage: {}, app: { getPath: () => '/tmp', isPackaged: false } };
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const EID = require_.resolve('electron', { paths: [D] });
    require_.cache[EID] = { id: EID, filename: EID, loaded: true, exports: E };
    stub('lib/pdfExtract.js', { tryExtractFromBrowser: async () => null });
    stub('lib/winEnum.js', { getVisibleWindows: () => [], getWindowTitle: () => 'A long article - Google Chrome' });
  });
  afterEach(() => { vi.restoreAllMocks(); setPlatform(realPlatform); });

  function load(body) {
    const limits = [];
    stub('lib/uiaHelper.js', {
      run: async (cmd, args) => {
        limits.push(Number(args[0]));
        return `<<<QM_WINDOW_START>>>\nA long article\n<<<QM_WINDOW_BODY>>>\n${body}\n<<<QM_WINDOW_END>>>`;
      },
    });
    setPlatform('win32');
    return { wc: fresh('lib/winCapture.js'), limits };
  }

  it('one window: up to 200,000 characters (was 15,000, then only the part on screen)', async () => {
    const LONG = 'w'.repeat(150_000);
    const { wc, limits } = load(LONG);
    const r = await wc.extractAccessibleText([{ hwnd: '100', tabTitle: '', displayName: '' }]);
    expect(limits).toEqual([200_000]);
    expect(r.text).toBe(LONG);
  });

  it('four windows share the budget evenly', async () => {
    const { wc, limits } = load('short page '.repeat(20));
    await wc.extractAccessibleText(['1', '2', '3', '4'].map((h) => ({ hwnd: h, tabTitle: '', displayName: '' })));
    expect(limits[0]).toBe(50_000);
  });
});
