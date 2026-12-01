// @vitest-environment node
/**
 * A GOOGLE SHEET IS READ AS ITS CELLS, NOT AS THE PAGE AROUND THEM.
 *
 * "read the emails listed in the clips engine tabs" (2026-10-27) got the sheet
 * tab names and no cell: Sheets draws its cells on a canvas, so a text read of
 * the page returns its menus, toolbar and tab bar — long enough to pass as a
 * real read, so no picture went either. Now:
 *   · the tab asks the sheet for its cells (Google's own CSV query export,
 *     every tab in the tab bar, same origin, the user's own session);
 *   · when it cannot, the read says it is the page around the cells and the
 *     caller takes a picture — for Docs, Sheets and Slides alike
 *     (lib/canvasEditor.js), on macOS and Windows;
 *   · an editor's address is never fetched: a private one answers with
 *     Google's sign-in page.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(import.meta.url);
const { canvasEditorKind, pageOnlyNote } = require(path.join(D, 'lib', 'canvasEditor.js'));

describe('what a Google editor is (lib/canvasEditor.js)', () => {
  it('by its address, else by its tab or window title', () => {
    expect(canvasEditorKind('https://docs.google.com/spreadsheets/d/1AbC/edit#gid=0', '')).toBe('sheet');
    expect(canvasEditorKind('https://docs.google.com/document/u/1/d/1AbC/edit', '')).toBe('doc');
    expect(canvasEditorKind('https://docs.google.com/presentation/d/1AbC/edit', '')).toBe('slides');
    expect(canvasEditorKind(null, 'Clips Engine - Google Sheets')).toBe('sheet');
    expect(canvasEditorKind(null, 'Pitch — Google Slides')).toBe('slides');
    expect(canvasEditorKind('https://www.zillow.com/b/x/', '2841 W Alamo Dr Flagstaff AZ | Zillow')).toBeNull();
    expect(canvasEditorKind('https://drive.google.com/drive/my-drive', 'My Drive - Google Drive')).toBeNull();
  });

  it('its note says what was read and is descriptive, never an order (it rides in capture text)', () => {
    for (const k of ['doc', 'sheet', 'slides']) {
      expect(pageOnlyNote(k)).toMatch(/not the document itself/);   // the server's whole-document check
      expect(pageOnlyNote(k)).not.toMatch(/\byou (?:must|should)\b|\bdo not\b|\balways\b/i);
    }
    expect(pageOnlyNote('sheet')).toMatch(/no cell was read/);
  });
});

describe('the cells, asked for from inside the tab (GSHEET_EXPORT_JS)', () => {
  const mac = require(path.join(D, 'lib', 'macCapture.js'));

  /** Run the page script against a fake Sheets page. */
  function inPage(href, { tabs = [], answer = (u) => ({ status: 200, text: `cells of ${u}` }) } = {}) {
    const u = new URL(href);
    const asked = [];
    function XMLHttpRequest() {
      let url;
      this.open = (method, target, sync) => { url = target; asked.push([method, target, sync]); };
      this.send = () => { const a = answer(url); this.status = a.status; this.responseText = a.text; };
    }
    const document = { querySelectorAll: (sel) => (sel === '.docs-sheet-tab-name' ? tabs.map((t) => ({ textContent: t })) : []) };
    const location = { hostname: u.hostname, pathname: u.pathname, hash: u.hash, search: u.search };
    const out = new Function('location', 'document', 'XMLHttpRequest', `return ${mac.GSHEET_EXPORT_JS};`)(location, document, XMLHttpRequest);
    return { out, asked };
  }

  it('every tab in the tab bar, by name, labelled, through the same-origin CSV export', () => {
    const { out, asked } = inPage('https://docs.google.com/spreadsheets/d/1AbC_x-9/edit#gid=0', { tabs: ['Submit2Clips@$100K', 'Account Information'] });
    expect(asked).toEqual([
      ['GET', '/spreadsheets/d/1AbC_x-9/gviz/tq?tqx=out:csv&sheet=Submit2Clips%40%24100K', false],
      ['GET', '/spreadsheets/d/1AbC_x-9/gviz/tq?tqx=out:csv&sheet=Account%20Information', false],
    ]);
    expect(out.startsWith('QMGSHEET>>>')).toBe(true);
    expect(out).toContain('[Sheet tab: Submit2Clips@$100K]\ncells of /spreadsheets/d/1AbC_x-9/gviz/tq?tqx=out:csv&sheet=Submit2Clips%40%24100K');
    expect(out).toContain('[Sheet tab: Account Information]\n');
  });

  it('no names in the bar: the open tab by its gid; a second signed-in account\'s path is kept', () => {
    expect(inPage('https://docs.google.com/spreadsheets/u/1/d/1AbC/edit#gid=1234567').asked)
      .toEqual([['GET', '/spreadsheets/u/1/d/1AbC/gviz/tq?tqx=out:csv&gid=1234567', false]]);
    expect(inPage('https://docs.google.com/spreadsheets/d/1AbC/edit').asked[0][1]).toBe('/spreadsheets/d/1AbC/gviz/tq?tqx=out:csv&gid=0');
  });

  it('at most 8 tabs; an error answer or a refusal counts as no cells', () => {
    const many = Array.from({ length: 12 }, (_, i) => `Tab ${i + 1}`);
    expect(inPage('https://docs.google.com/spreadsheets/d/1AbC/edit', { tabs: many }).asked).toHaveLength(8);
    const wrapped = inPage('https://docs.google.com/spreadsheets/d/1AbC/edit', {
      tabs: ['A'], answer: () => ({ status: 200, text: '/*O_o*/\ngoogle.visualization.Query.setResponse({"status":"error"});' }),
    });
    expect(wrapped.out).toBe('');                         // and then the gid fallback was tried too
    expect(inPage('https://docs.google.com/spreadsheets/d/1AbC/edit', { answer: () => ({ status: 403, text: 'denied' }) }).out).toBe('');
  });

  it('any other page answers nothing: the page is read as before', () => {
    expect(inPage('https://docs.google.com/document/d/1AbC/edit').out).toBe('');
    expect(inPage('https://example.com/spreadsheets/d/1AbC/edit').out).toBe('');
  });

  it('fits inside an AppleScript string as it is: no double quotes, no backslashes', () => {
    expect(mac.GSHEET_EXPORT_JS).not.toMatch(/["\\]/);
  });

  it('the caller keeps the cells whole, says what they are, and caps them', () => {
    const r = mac.docsText('QMGSHEET>>>[Sheet tab: A]\nname,email\nAbby,abby@x.com', 12000);
    expect(r.whole).toBe(true);
    expect(r.body).toMatch(/^\(The cells of this Google Sheet, from its own CSV export, one block per sheet tab\./);
    expect(r.body).toContain('Abby,abby@x.com');
    expect(mac.docsText('QMGSHEET>>>', 100)).toEqual({ body: '(This Google Sheet is empty.)', whole: true });
    // Whole up to the screen-text budget (200,000; was 24,000), then cut with a note.
    const whole = mac.docsText('QMGSHEET>>>' + 'x'.repeat(30000), 12000);
    expect(whole.body.endsWith('x'.repeat(30000))).toBe(true);
    const long = mac.docsText('QMGSHEET>>>' + 'x'.repeat(210000), 12000);
    expect(long.body.endsWith('[… context truncated: 10,000 more characters were not included]')).toBe(true);
  });
});

describe('the readers (source)', () => {
  const MC = readFileSync(path.join(D, 'lib/macCapture.js'), 'utf8');
  const byTitle = MC.slice(MC.indexOf('async function _extractTabByTitleMac'), MC.indexOf('async function _extractBrowserTextMac'));
  const ladder = MC.slice(MC.indexOf('async function _extractBrowserTextMac'), MC.indexOf('* Extract page text from one or more macOS browser tabs'));

  it('a Sheet tab read by its title asks for its cells first, in Chrome and Safari', () => {
    expect(byTitle).toMatch(/if u starts with "https:\/\/docs\.google\.com\/spreadsheets\/" then/);
    expect(byTitle).toMatch(/do JavaScript "\$\{GSHEET_EXPORT_JS\}" in t/);
    expect(byTitle).toMatch(/execute t javascript "\$\{GSHEET_EXPORT_JS\}"/);
    expect(byTitle).toMatch(/return \{ url: u, body: b \? \(_isExport\(b\) \? b : cutWithNote\(b, charLimit\)\) : null \};/);
  });

  it('an editor\'s address is never fetched', () => {
    expect(ladder).toMatch(/&& url && \/\^https\?:\\\/\\\/\/i\.test\(url\) && !canvasEditorKind\(url, tabTitle\)\) \{/);
  });
});

describe('a Sheet whose cells were not read gets its note and a picture (extractTextMac, end to end)', () => {
  const MENUS = 'File Edit View Insert Format Data Tools Extensions Help · 100% · $ % .0 .00 123 · Default · 10 · '
    + 'Submit2Clips@$100K · Account Information · Weekly Tasks · Future Projects · Notes · Share · Explore';
  let mac, plat, fetched;

  beforeAll(() => {
    // osascript: the tab is found by its title; its script answers with the menus only
    // (JavaScript from Apple Events off, or the export refused).
    const cp = require('child_process');
    cp.exec = (cmd, opts, cb) => {
      if (typeof opts === 'function') { cb = opts; opts = {}; }
      const file = (cmd.match(/"([^"]+)"$/) || [])[1];
      let script = '';
      try { script = readFileSync(file, 'utf8'); } catch { /* none */ }
      const out = script.includes('<<<QMBODY>>>')
        ? `https://docs.google.com/spreadsheets/d/1AbC/edit#gid=0<<<QMBODY>>>${MENUS}`
        : '';
      setTimeout(() => cb(null, out, ''), 0);
      return { kill() {} };
    };
    const stub = (rel, exports) => { require.cache[require.resolve(path.join(D, rel))] = { id: rel, loaded: true, exports }; };
    stub('lib/automationPermission.js', { isBrowserScriptable: () => true, check: () => 'granted', TARGETS: {}, APP_NAME_KEYS: {} });
    fetched = [];
    stub('lib/urlFetch.js', { fetchUrlAsText: async (u) => { fetched.push(u); return 'Sign in - Google Accounts '.repeat(20); } });
    stub('lib/pdfExtract.js', { tryExtractFromBrowser: async () => null });
    delete require.cache[require.resolve(path.join(D, 'lib/macCapture.js'))];
    plat = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    mac = require(path.join(D, 'lib/macCapture.js'));
  });
  afterAll(() => { Object.defineProperty(process, 'platform', plat); });

  it('says no cell was read, asks for the picture, and never fetches the sign-in page', async () => {
    const spec = { appName: 'Google Chrome', tabTitle: 'Clips Engine - Google Sheets', displayName: 'Clips Engine' };
    const r = await mac.extractTextMac([spec]);
    expect(r.text).toMatch(/no cell was read/);
    expect(r.text).toContain(mac.GSHEET_NOT_READ_NOTE);
    expect(r.failedSpecs).toEqual([spec]);        // the caller screenshots it
    expect(fetched).toEqual([]);
  });
});
