import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import rtMod from '../../../lib/richText.js';

/**
 * "It isn't really good at cleaning documents, multi lines, adding bold/
 * italics… and lines." On a Google Doc, QuickDot read the selection as PLAIN
 * text (the table arrived as one cell per line, so the model rebuilt it with
 * the wrong columns) and pasted the model's Markdown back as plain text (literal
 * `**`, `###`, `|`). Now the clipboard's HTML goes in as Markdown and the answer
 * goes back as rich text.
 */
const rt = rtMod;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const MD = readFileSync(path.join(D, 'ipc/magicDot.js'), 'utf8');

// Shaped like Google Docs' clipboard HTML: a font-weight:normal <b> wrapper,
// emphasis as inline styles on <span>s, every block's text inside a <p>.
const GDOC = `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1">
<h1 dir="ltr"><span style="font-size:20pt;font-weight:400">ReelHunter — Phase 1</span></h1>
<p dir="ltr"><span style="font-weight:700">Overview</span></p>
<p dir="ltr"><span style="font-weight:400">Phase 1 has </span><span style="font-style:italic">4 items</span><span>.</span></p>
<div dir="ltr" align="left"><table style="border:none"><colgroup><col width="20"></colgroup><tbody>
<tr><td><p><span style="font-weight:700">#</span></p></td><td><p><span style="font-weight:700">Item</span></p></td><td><p><span style="font-weight:700">Type</span></p></td></tr>
<tr><td><p><span>1</span></p></td><td><p><span>Preview button does nothing</span></p></td><td><p><span>Bug</span></p></td></tr>
</tbody></table></div>
<h3 dir="ltr"><span>1. Bug: Preview</span></h3>
<ol><li dir="ltr"><p><span>Open a reel.</span></p></li><li><p><span>Click Preview.</span></p></li></ol>
<ul><li role="checkbox" aria-checked="false"><p><span>Clicking Preview plays.</span></p></li><li role="checkbox" aria-checked="true"><p><span>Done one.</span></p></li></ul>
<hr><p><span style="font-weight:700">Expected:</span><span> a preview plays &amp; nothing breaks.</span></p></b>`;

describe('htmlToMarkdown: the document as the model should see it', () => {
  const md = rt.htmlToMarkdown(GDOC);
  it('headings keep their level; the normal-weight wrapper does not bold everything', () => {
    expect(md).toMatch(/^# ReelHunter — Phase 1$/m);
    expect(md).toMatch(/^### 1\. Bug: Preview$/m);
    expect(md).not.toMatch(/\*\*ReelHunter/);
  });
  it('inline-style bold and italic come through', () => {
    expect(md).toMatch(/^\*\*Overview\*\*$/m);
    expect(md).toMatch(/Phase 1 has \*4 items\*\./);
    expect(md).toMatch(/\*\*Expected:\*\* a preview plays & nothing breaks\./);
  });
  it('a table stays a table, with every column, header first', () => {
    expect(md).toMatch(/^\| \*\*#\*\* \| \*\*Item\*\* \| \*\*Type\*\* \|$/m);
    expect(md).toMatch(/^\| --- \| --- \| --- \|$/m);
    expect(md).toMatch(/^\| 1 \| Preview button does nothing \| Bug \|$/m);
  });
  it('numbered lists, checkboxes and rules survive (a <p> inside an <li> keeps its marker)', () => {
    expect(md).toMatch(/^1\. Open a reel\.\n2\. Click Preview\.$/m);
    expect(md).toMatch(/^- ☐ Clicking Preview plays\.$/m);
    expect(md).toMatch(/^- ☑ Done one\.$/m);
    expect(md).toMatch(/^---$/m);
  });
});

describe('markdownToHtml: what the document gets back', () => {
  it('real headings, emphasis, lists (nested), checkboxes and tables', () => {
    const html = rt.markdownToHtml('# T\n\n**Overview**\nline two\n\n| A | B |\n|---|---|\n| 1 | **x** |\n\n* a\n* b\n  * c\n1. one\n2. two\n\n- ☐ todo\n\n---\n\n*it* and ~~gone~~');
    expect(html).toMatch(/<h1>T<\/h1>/);
    expect(html).toMatch(/<p><b>Overview<\/b><br>line two<\/p>/);
    expect(html).toMatch(/<table[^>]*><thead><tr><th[^>]*>A<\/th><th[^>]*>B<\/th><\/tr><\/thead><tbody><tr><td[^>]*>1<\/td><td[^>]*><b>x<\/b><\/td><\/tr><\/tbody><\/table>/);
    expect(html).toMatch(/<ul><li>a<\/li><li>b<ul><li>c<\/li><\/ul><\/li><\/ul><ol><li>one<\/li><li>two<\/li><\/ol>/);
    expect(html).toMatch(/<ul><li>☐ todo<\/li><\/ul>/);
    expect(html).toMatch(/<hr>/);
    expect(html).toMatch(/<i>it<\/i> and <s>gone<\/s>/);
  });
  it('escapes HTML in the text, so a result can never inject markup', () => {
    expect(rt.markdownToHtml('a <script>x</script> & b')).toBe('<p>a &lt;script&gt;x&lt;/script&gt; &amp; b</p>');
  });
  it('round-trips the Google Doc sample: structure in, structure out', () => {
    const back = rt.markdownToHtml(rt.htmlToMarkdown(GDOC));
    for (const t of ['<h1>', '<h3>', '<table', '<ol>', '<ul>', '<hr>', '<b>Overview</b>', '<i>4 items</i>']) expect(back).toContain(t);
  });
});

describe('QuickDot uses it', () => {
  it('the clipboard read keeps the HTML flavour, and restores the user\'s own HTML too', () => {
    expect(MD).toMatch(/_activeSelectionHtml = clipboard\.readHTML\(\) \|\| '';/);
    expect(MD).toMatch(/if \(savedHtml\) clipboard\.write\(\{ text: saved, html: savedHtml \}\);/);
  });
  it('the model gets the Markdown form and a rule to keep the structure; a plain selection is told not to invent Markdown', () => {
    expect(MD).toMatch(/const sel = _selectionForModel\(\);/);
    // The request is built in one place, shared with Notes' transforms
    // (lib/transformCommand.js, transform-command.test.js): the selection's
    // text and whether it is rich go in, the rules for each come out.
    expect(MD).toContain('buildTransformCommand({ instruction: prompt.prompt, text: sel.text, rich: sel.rich })');
    const TC = readFileSync(path.join(D, 'lib', 'transformCommand.js'), 'utf8');
    expect(TC).toMatch(/Text:\\n\$\{text\}/);
    expect(TC).toMatch(/every table with the same columns and a header row/);
    expect(TC).toMatch(/Do not add Markdown symbols/);
  });
  it('a Replace pastes rich text (HTML + plain) when the selection was rich; Copy does the same', () => {
    // The flavours are richText.clipboardFlavours, one place for both.
    expect(MD).toMatch(/clipboardFlavours\(text, \{ rich: _lastResultRich \}\)/);
    expect(MD).toMatch(/if \(f\.html\) \{ clipboard\.write\(f\); return 'rich'; \}/);
    expect(rt.clipboardFlavours('**Hi** there', { rich: true })).toEqual({ text: 'Hi there', html: '<meta charset="utf-8"><p><b>Hi</b> there</p>' });
    expect(rt.clipboardFlavours('**Hi** there', { rich: false })).toEqual({ text: '**Hi** there' });
    expect(rt.clipboardFlavours('Hi there', { rich: true })).toEqual({ text: 'Hi there' });
    expect(MD).toMatch(/pasting as \$\{_writeResultToClipboard\(text\)\} text/);
    expect(MD).toMatch(/magic-dot:copy — writing [^\n]*_writeResultToClipboard\(text\)/);
  });
  it('a selection read any other way (AX, right-click) carries no stale HTML', () => {
    expect(MD).toMatch(/_activeSelectionText = ax\.text;\s*_activeSelectionHtml = '';/);
    expect(MD).toMatch(/_activeSelectionText = t;\s*_activeSelectionHtml = '';/);
    // A read through UIAutomation leaves the last copy's HTML in place: it is
    // used only with the text it was copied with.
    expect(MD).toMatch(/_activeSelectionHtmlText = text \|\| null;/);
    expect(MD).toMatch(/const html = _activeSelectionHtmlText === _activeSelectionText \? _activeSelectionHtml : '';/);
  });
});
