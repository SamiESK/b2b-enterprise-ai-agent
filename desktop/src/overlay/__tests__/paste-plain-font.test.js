import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// A plain email reply pasted into Gmail (Safari) came out in Times, larger and
// double-spaced: the HTML clipboard flavour names no font, so the browser used
// its default. Unformatted text then pasted as plain text and took the
// editor's font, but formatted text still went as HTML.
//
// 2026-10-29, the same Gmail in Safari: a reply with a numbered list of bold
// points came out in two fonts, the paragraphs in Times at 16px and the list
// items in Gmail's Arial with their numbers gone and two blank lines between
// them. The items had been bare <li>s with no <ol> around them. Now formatted
// text goes as HTML only where Chromium reads it (the field keeps its font,
// checked with a real paste) and as plain text everywhere else; and the HTML
// has real lists.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const md = createRequire(import.meta.url)(path.join(D, 'lib/markdownConvert.js'));

const REPLY = 'Hi Jack,\n\nThank you for reaching out. I am open to a chat this week.\n\nSincerely,\nSami Eskirjeh';
// That reply, cut down: bold-labelled points, a blank line between each, as the model wrote them.
const DISPUTE = 'Several critical points undermine your position:\n\n'
  + '1. **The timeline is damning.** The billing began March 12.\n\n'
  + '2. **The credit is inadequate.** The $444.36 credit is short.\n\n'
  + '3. **Framing it as a "courtesy" does not reduce your liability.** It is a contradiction.\n\n'
  + 'I am formally requesting that the balance be cleared.\n\nSincerely,\nSami Eskirjeh';
const CHROME_EXE = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

/** Every <li> in the HTML, and whether it sits in a list. */
function items(html) {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  return [...doc.querySelectorAll('li')].map((li) => ({ text: li.textContent, inList: /^(OL|UL)$/.test(li.parentElement.tagName), list: li.parentElement }));
}

describe('paste: HTML only when there is formatting', () => {
  it('a plain reply has no HTML flavour, in any rich-text app', () => {
    for (const app of ['Safari', 'Google Chrome', 'Mail', 'Microsoft Outlook', '']) {
      expect(md.convertForApp(REPLY, app).html, app).toBeNull();
    }
    expect(md.convertForApp(REPLY, 'Safari').text).toBe(REPLY);
  });

  it('into a Chromium browser, bold, lists and headings still paste as HTML', () => {
    expect(md.convertForApp('Agenda:\n- one\n- two', 'Google Chrome').html).toContain('<ul><li>one</li><li>two</li></ul>');
    expect(md.convertForApp('This is **important**.', 'Arc').html).toContain('<b>important</b>');
    expect(md.convertForApp('## Plan\nShip it', 'Microsoft Edge').html).toBe('<h2>Plan</h2>Ship it');
  });

  it('an email address, a snake_case word or a sum is not "formatting"', () => {
    expect(md.htmlIfFormatted('Write to sami@tryquickmind.com today.')).toBeNull();
    expect(md.htmlIfFormatted('Set user_id and other_name, then 2 * 3 * 4.')).toBeNull();
    expect(md.htmlIfFormatted('Tom & Jerry <3')).toBeNull();
  });

  it('Slack keeps its HTML (it renders it, and fonts are Slack\'s own)', () => {
    expect(md.convertForApp('Hi team', 'Slack').mode).toBe('slack');
    expect(md.convertForApp('**Hi** team', 'Slack').html).toContain('<b>Hi</b>');
  });

  it('the strip Copy button follows the same rule', () => {
    const src = readFileSync(path.join(D, 'ipc/strip.js'), 'utf8');
    const h = src.slice(src.indexOf('"strip:copy-to-clipboard"'));
    expect(h.slice(0, 600)).toContain('htmlIfFormatted(text)');
    expect(h.slice(0, 600)).toContain('clipboard.writeText(text)');
  });
});

describe('everywhere but Chromium, formatted text pastes as plain text', () => {
  it('Safari, Mail, Notes, Pages, Word, Outlook, Firefox: no HTML; the numbers stay, the asterisks go', () => {
    for (const app of ['Safari', 'Mail', 'Notes', 'TextEdit', 'Pages', 'Microsoft Word', 'Microsoft Outlook', 'Firefox', '']) {
      const r = md.convertForApp(DISPUTE, app);
      expect(r.html, app).toBeNull();
      expect(r.text).toContain('1. The timeline is damning. The billing began March 12.\n\n2. The credit is inadequate.');
      expect(r.text).not.toMatch(/\*/);
    }
  });

  it('Windows: the window\'s program decides, since the app name there is a tab\'s title', () => {
    expect(md.convertForApp(DISPUTE, 'Inbox (3) - Gmail', { program: CHROME_EXE }).html).toMatch(/^Several critical points/);
    expect(md.convertForApp(DISPUTE, 'Inbox - Outlook', { program: 'C:\\Office16\\OUTLOOK.EXE' }).html).toBeNull();
    expect(md.convertForApp(DISPUTE, 'Inbox (3) - Gmail').html).toBeNull();   // nothing known: plain
    for (const p of ['Google Chrome', 'Brave Browser', 'Vivaldi', 'Microsoft\u200b Edge', 'C:\\x\\msedge.exe', 'C:\\x\\brave.exe']) {
      expect(md.keepsFieldFont(p), p).toBe(true);
    }
    for (const p of ['Safari', 'Mail', 'Firefox', 'C:\\x\\firefox.exe', 'C:\\x\\WINWORD.EXE', 'Edge cases - Word', '']) {
      expect(md.keepsFieldFont(p), p).toBe(false);
    }
  });

  it('the paste hands over what is behind the window', () => {
    const src = readFileSync(path.join(D, 'ipc/strip.js'), 'utf8');
    const paste = src.slice(src.indexOf('ipcMain.on("replace-selection"'));
    expect(paste).toMatch(/const _program = _pasteProgram\(_origin, appName\);\s+const \{ text: convertedText, html, mode \} = convertForApp\(text, appName, \{ program: _program \}\);/);
    const helper = src.slice(src.indexOf('function _pasteProgram('), src.indexOf('function register('));
    expect(helper).toMatch(/if \(process\.platform !== 'win32'\) return appName;/);
    expect(helper).toMatch(/\(origin && origin\.hwnd\)[\s\S]*chip\.exePath/);
  });
});

describe('the HTML: real lists, and nothing but the text', () => {
  it('a numbered list with blank lines between items is ONE <ol>, its items kept apart', () => {
    const html = md.toHtml(DISPUTE);
    const li = items(html);
    expect(li.map((x) => x.text)).toEqual([
      'The timeline is damning. The billing began March 12.',
      'The credit is inadequate. The $444.36 credit is short.',
      'Framing it as a "courtesy" does not reduce your liability. It is a contradiction.',
    ]);
    expect(li.every((x) => x.inList && x.list === li[0].list && x.list.tagName === 'OL')).toBe(true);
    expect(html).toContain('position:<ol><li><b>The timeline is damning.</b>');
    expect(html).toContain('<li style="margin-top:0.75em"><b>The credit is inadequate.</b>');
    // The blank lines around the list are its margins, not extra <br>s.
    expect(html).toContain('</li></ol>I am formally requesting');
  });

  it('never names a font or a size', () => {
    expect(md.toHtml(DISPUTE)).not.toMatch(/font|size|<span|<p\b|<div/i);
  });

  it('a tight list stays tight; a list that starts at 3 says so; indents nest', () => {
    expect(md.toHtml('- a\n- b')).toBe('<ul><li>a</li><li>b</li></ul>');
    expect(md.toHtml('3. c\n4. d')).toBe('<ol start="3"><li>c</li><li>d</li></ol>');
    const nested = md.toHtml('1. one\n   - sub a\n   - sub b\n2. two');
    expect(nested).toBe('<ol><li>one<ul><li>sub a</li><li>sub b</li></ul></li><li>two</li></ol>');
    expect(items(nested).every((x) => x.inList)).toBe(true);
  });

  it('a different kind of list after a list is a list of its own', () => {
    expect(md.toHtml('1. a\n2. b\n- c')).toBe('<ol><li>a</li><li>b</li></ol><ul><li>c</li></ul>');
  });

  it('text is escaped: a < or & in an answer is text, never markup', () => {
    expect(md.toHtml('**Note:** 2 < 3 & <b>x</b>')).toBe('<b>Note:</b> 2 &lt; 3 &amp; &lt;b&gt;x&lt;/b&gt;');
  });

  it('italics only at a word\'s edge; links are links; code keeps its asterisks', () => {
    expect(md.toHtml('**Go:** user_id and *now*')).toBe('<b>Go:</b> user_id and <i>now</i>');
    expect(md.toHtml('**See** [the docs](https://example.com/a?b=1)')).toBe('<b>See</b> <a href="https://example.com/a?b=1">the docs</a>');
    expect(md.toHtml('**Run** `a * b * c`')).toBe('<b>Run</b> <code>a * b * c</code>');
  });

  it('plain text keeps snake_case and sums whole', () => {
    expect(md.toPlain('Set user_id and other_name to 2 * 3 * 4, **now**.')).toBe('Set user_id and other_name to 2 * 3 * 4, now.');
  });
});
