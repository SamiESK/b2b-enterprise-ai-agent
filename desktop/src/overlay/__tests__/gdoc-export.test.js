// @vitest-environment node
/**
 * A GOOGLE DOC IS READ AS ITS DOCUMENT, NOT AS THE PAGE AROUND IT.
 *
 * Docs paints the document into a <canvas>, so innerText (and Safari's
 * `text of tab`) return the menus, the toolbar and the outline. 2026-10-12:
 * "update this document and mark all of it complete" read 1129 characters of
 * a long plan, and the Assistant went to change a heading from the outline.
 *
 * The tab now asks Docs for the document's own plain-text export (same
 * origin, the user's session, read-only). When it cannot (JavaScript from
 * Apple Events is off), the capture says the document itself was not read,
 * and the server does not offer an in-place edit built from the outline.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(import.meta.url);
const MC = readFileSync(path.join(D, 'lib/macCapture.js'), 'utf8');
const mac = require(path.join(D, 'lib', 'macCapture.js'));

/** Run the injected expression against a fake page: its address, and what Docs answers. */
function inPage(href, answer = { status: 200, text: '\uFEFFReelHunter\r\n☐ Fix login' }) {
  const u = new URL(href);
  const asked = [];
  function XMLHttpRequest() {
    this.open = (method, url, sync) => asked.push([method, url, sync]);
    this.send = () => { this.status = answer.status; this.responseText = answer.text; };
  }
  const out = new Function('location', 'XMLHttpRequest', `return ${mac.GDOC_EXPORT_JS};`)({ hostname: u.hostname, pathname: u.pathname }, XMLHttpRequest);
  return { out, asked };
}

describe('the export, asked for from inside the tab', () => {
  it('a Google Doc answers with its own text, marked as the whole document', () => {
    const { out, asked } = inPage('https://docs.google.com/document/d/1AbC_x-9/edit?tab=t.0');
    expect(asked).toEqual([['GET', '/document/d/1AbC_x-9/export?format=txt', false]]);
    expect(out.startsWith('QMGDOC>>>')).toBe(true);
    expect(mac.docsText(out, 12000)).toEqual({ body: 'ReelHunter\n☐ Fix login', whole: true });
  });

  it('the signed-in account in the address is kept', () => {
    expect(inPage('https://docs.google.com/document/u/1/d/1AbC/edit').asked[0][1]).toBe('/document/u/1/d/1AbC/export?format=txt');
  });

  it('any other page, or a Doc that will not export, answers nothing: the page is read as before', () => {
    expect(inPage('https://docs.google.com/spreadsheets/d/1AbC/edit').out).toBe('');
    expect(inPage('https://example.com/document/d/1AbC/edit').out).toBe('');
    expect(inPage('https://docs.google.com/document/d/1AbC/edit', { status: 403, text: 'denied' }).out).toBe('');
  });

  it('fits inside an AppleScript string as it is: no double quotes, no backslashes', () => {
    expect(mac.GDOC_EXPORT_JS).not.toMatch(/["\\]/);
  });
});

describe('what the caller keeps', () => {
  it('a document goes whole up to the screen-text budget (200,000), then is marked cut', () => {
    // Whole text first (lib/contextBudget.js, ADR 0032): a reader's smaller
    // share never cuts a document read whole.
    expect(mac.docsText('QMGDOC>>>' + 'x'.repeat(150000), 12000)).toEqual({ body: 'x'.repeat(150000), whole: true });
    const r = mac.docsText('QMGDOC>>>' + 'x'.repeat(250000), 12000);
    expect(r.whole).toBe(true);
    expect(r.body).toBe('x'.repeat(200000) + '\n\n[… context truncated: 50,000 more characters were not included]');
  });

  it('an empty Doc says so; anything else is cut to the limit, saying how much was left out', () => {
    expect(mac.docsText('QMGDOC>>>\uFEFF', 100)).toEqual({ body: '(This Google Doc is empty.)', whole: true });
    expect(mac.docsText('File Edit View', 4)).toEqual({ body: 'File\n\n[… context truncated: 10 more characters were not included]', whole: false });
    expect(mac.docsText('File', 4)).toEqual({ body: 'File', whole: false });
    expect(mac.docsText(null, 4)).toEqual({ body: null, whole: false });
  });

  it('a Google Doc is known by its address, or by its tab title when there is no address', () => {
    expect(mac.isGoogleDoc('https://docs.google.com/document/d/1AbC/edit', '')).toBe(true);
    expect(mac.isGoogleDoc(null, 'ReelHunter — Phase 1 Bugs & Missing Features - Google Docs')).toBe(true);
    expect(mac.isGoogleDoc('https://docs.google.com/spreadsheets/d/1AbC/edit', 'Budget - Google Sheets')).toBe(false);
  });
});

describe('the readers', () => {
  const byTitle = MC.slice(MC.indexOf('async function _extractTabByTitleMac'), MC.indexOf('async function _extractBrowserTextMac'));
  const ladder = MC.slice(MC.indexOf('async function _extractBrowserTextMac'), MC.indexOf('* Extract page text from one or more macOS browser tabs'));
  const active = MC.slice(MC.indexOf('async function _extractPageTextMac'), MC.indexOf('* Extract readable text from a NON-browser macOS app'));

  it('a tab read by its title asks a Doc for its export first, before the rendered text', () => {
    expect(byTitle).toMatch(/if u starts with "https:\/\/docs\.google\.com\/document\/" then/);
    expect(byTitle).toMatch(/do JavaScript "\$\{GDOC_EXPORT_JS\}" in t/);
    expect(byTitle).toMatch(/execute t javascript "\$\{GDOC_EXPORT_JS\}"/);
    const safari = byTitle.slice(byTitle.indexOf('const bodyExtract = isSafari'));
    expect(safari.indexOf('${gdocExtract}')).toBeLessThan(safari.indexOf('set b to (text of t)'));
  });

  it('the active tab asks the same (a Sheet for its cells), and falls back to its text', () => {
    expect(active).toMatch(/var g=\$\{GDOC_EXPORT_JS\};if\(g\)\{return g;\}var s=\$\{GSHEET_EXPORT_JS\};if\(s\)\{return s;\}return document\.body/);
    expect(active).toMatch(/return _isExport\(out\) \? out : cutWithNote\(out, charLimit\);/);
  });

  it('the whole document is never replaced by a lower rung, however short', () => {
    expect(ladder).toMatch(/\(\{ body, whole \} = _docsText\(r\.body, charLimit\)\);/);
    expect(ladder).toMatch(/if \(!whole && \(!body \|\| body\.trim\(\)\.length < 150\) && url/);
    expect(ladder).toMatch(/\(\{ body, whole \} = _docsText\(await _extractPageTextMac\(appName, charLimit\), charLimit\)\);/);
  });

  it('a Doc read without its export says the document itself was not read, and still gets a screenshot', () => {
    // Every Google editor the same way (gsheet-export.test.js): a Doc keeps its own note.
    expect(ladder).toMatch(/const editor = canvasEditorKind\(url, title\);/);
    expect(ladder).toMatch(/if \(!whole && body && body\.trim\(\) && editor\) \{\n\s+const note = editor === 'doc' \? GDOC_NOT_READ_NOTE : editor === 'sheet' \? GSHEET_NOT_READ_NOTE : pageOnlyNote\(editor\);\n\s+body = `\$\{body\.trim\(\)\}\\n\\n\$\{note\}`;/);
    expect(ladder).toMatch(/const hasBody = trimmed\.length > 150 && !pageOnly;/);
    expect(mac.GDOC_NOT_READ_NOTE).toMatch(/not the document itself/);
    // Descriptive, not imperative: it rides in quarantined capture text.
    expect(mac.GDOC_NOT_READ_NOTE).not.toMatch(/\byou (?:must|should)\b|\bdo not\b|\balways\b/i);
  });
});
