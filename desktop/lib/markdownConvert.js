'use strict';

/**
 * markdownConvert.js — App-aware markdown format conversion.
 *
 * Converts AI command output from standard markdown to the target app's
 * native formatting syntax before pasting. Only applies to AI command
 * responses, never to user dictation.
 *
 * Modes:
 *   slack          — **bold** → *bold*, *italic* → _italic_, strip ## headings
 *   markdown_native — pass through unchanged (Discord, Reddit, GitHub, etc.)
 *   plain          — strip all markdown formatting, keep text only; formatted
 *                    text also goes as HTML into a Chromium browser, the one
 *                    place it keeps the field's font (keepsFieldFont)
 *
 * Kill switch: MARKDOWN_CONVERT_ENABLED=false
 */

const ENABLED = process.env.MARKDOWN_CONVERT_ENABLED !== 'false';

// ── App detection rules ──────────────────────────────────────────────────────

const SLACK_RE      = /\bslack\b/i;
const MD_NATIVE_RE  = /\b(discord|reddit|github|gitlab|notion|obsidian|linear|joplin|typora|mark\s*text|stack\s*edit|teams)\b/i;
// TODO v2: rich mode for Outlook, Word, Gmail, Apple Mail
// const RICH_RE    = /\b(outlook|word|gmail|apple\s*mail|mail)\b/i;

/**
 * Detect the formatting mode for a given app name.
 * @param {string} appName — display name or process name of the target app
 * @returns {'slack' | 'markdown_native' | 'plain'}
 */
function detectMode(appName) {
  if (!appName) return 'plain';
  if (SLACK_RE.test(appName))     return 'slack';
  if (MD_NATIVE_RE.test(appName)) return 'markdown_native';
  return 'plain';
}

// ── Converters ───────────────────────────────────────────────────────────────

/**
 * Convert markdown to Slack's formatting syntax.
 * Slack uses: *bold*, _italic_, ~strikethrough~, `code`, ```code block```
 */
function toSlack(text) {
  let out = text;

  // ## Headings → *Heading* (Slack bold — no heading syntax in Slack)
  out = out.replace(/^#{1,6}\s+(.+)$/gm, '*$1*');

  // **bold** → *bold* (Slack uses single * for bold)
  out = out.replace(/\*\*(.+?)\*\*/g, '*$1*');

  // __bold__ → *bold*
  out = out.replace(/__(.+?)__/g, '*$1*');

  // ~~strikethrough~~ → ~strikethrough~
  out = out.replace(/~~(.+?)~~/g, '~$1~');

  // Horizontal rules → remove (Slack doesn't support)
  out = out.replace(/^---+$/gm, '');

  // Clean up excessive blank lines
  out = out.replace(/\n{3,}/g, '\n\n');

  return out.trim();
}

/**
 * Strip all markdown formatting, keep plain text only.
 */
function toPlain(text) {
  let out = text;

  // Fenced code blocks FIRST: drop the ``` marker lines, keep the code
  // verbatim, and shield it (via placeholders) from every rule below. The
  // inline-code rule would otherwise chew through the triple backticks and
  // paste "```javascript" into the target app, and the bold/italic rules
  // would corrupt real code (**kwargs, _private, a * b).
  const _fenced = [];
  out = out.replace(/^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm, (m, code) => {
    _fenced.push(code.replace(/\n$/, ''));
    return `\x00QMFENCE${_fenced.length - 1}\x00`;
  });

  // Remove headings markers
  out = out.replace(/^#{1,6}\s+/gm, '');

  // Remove bold/italic markers. A single * or _ marks italics only at a word's
  // edge: "user_id and other_name" and "2 * 3 * 4" are not italics.
  out = out.replace(/\*\*(.+?)\*\*/g, '$1');
  out = out.replace(ITALIC_STAR, '$1');
  out = out.replace(/__(.+?)__/g, '$1');
  out = out.replace(ITALIC_UNDERSCORE, '$1');

  // Remove strikethrough
  out = out.replace(/~~(.+?)~~/g, '$1');

  // Remove inline code backticks (keep content)
  out = out.replace(/`([^`]+)`/g, '$1');

  // Stray/unclosed fence markers (closed blocks were extracted above)
  out = out.replace(/^[ \t]*```[^\n]*$/gm, '');

  // Remove horizontal rules
  out = out.replace(/^---+$/gm, '');

  // Remove link syntax [text](url) → text
  out = out.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');

  // Remove image syntax ![alt](url) → alt
  out = out.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1');

  // Clean up excessive blank lines
  out = out.replace(/\n{3,}/g, '\n\n');

  // Restore fenced code content untouched
  out = out.replace(/\x00QMFENCE(\d+)\x00/g, (m, i) => _fenced[+i]);

  return out.trim();
}

// A single * or _ is italics only at a word's edge, never inside one
// ("user_id", "first_last@x.com") or between spaces ("2 * 3 * 4").
const ITALIC_STAR = /(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])/g;
const ITALIC_UNDERSCORE = /(?<![\w_])_(?![\s_])(.+?)(?<![\s_])_(?![\w_])/g;

const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** One line of Markdown → inline HTML: bold, italic, strikethrough, code, links. */
function inlineHtml(line) {
  const code = [];
  let out = escHtml(line).replace(/`([^`]+)`/g, (m, c) => { code.push(c); return `\x00QMCODE${code.length - 1}\x00`; });
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (m, label, href) => `<a href="${href.replace(/"/g, '&quot;')}">${label}</a>`);
  out = out.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  out = out.replace(/__(.+?)__/g, '<b>$1</b>');
  out = out.replace(ITALIC_STAR, '<i>$1</i>');
  out = out.replace(ITALIC_UNDERSCORE, '<i>$1</i>');
  out = out.replace(/~~(.+?)~~/g, '<s>$1</s>');
  return out.replace(/\x00QMCODE(\d+)\x00/g, (m, i) => `<code>${code[+i]}</code>`);
}

const LIST_ITEM = /^(\s*)([-*+•]|\d+[.)])\s+(.*)$/;

/**
 * The list that starts at lines[start], as ONE <ol>/<ul> (nested by indent).
 * A blank line between two items keeps the list going, as Markdown reads it:
 * a model writes "1. …" / blank / "2. …", and each item used to be a bare <li>
 * of its own, numbered by nothing.
 */
function listHtml(lines, start) {
  const items = [];
  let i = start, loose = false;
  while (i < lines.length) {
    const m = LIST_ITEM.exec(lines[i]);
    if (m) {
      items.push({ indent: m[1].replace(/\t/g, '  ').length, ordered: /\d/.test(m[2]), num: parseInt(m[2], 10), text: m[3] });
      i++;
      continue;
    }
    if (!lines[i].trim()) {
      let j = i;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j < lines.length && LIST_ITEM.test(lines[j])) { loose = true; i = j; continue; }
      break;
    }
    // An indented line under an item is the item's own next line.
    if (/^\s{2,}\S/.test(lines[i])) { items[items.length - 1].text += '\n' + lines[i].trim(); i++; continue; }
    break;
  }

  const parts = [], stack = [];
  // A loose list keeps its items apart, as the blank lines did.
  const li = (first) => (loose && !first ? '<li style="margin-top:0.75em">' : '<li>');
  const open = (it) => {
    stack.push(it);
    parts.push(it.ordered ? `<ol${it.num > 1 ? ` start="${it.num}"` : ''}>` : '<ul>', li(true));
  };
  const close = () => parts.push('</li>', stack.pop().ordered ? '</ol>' : '</ul>');
  for (const it of items) {
    while (stack.length && it.indent < stack[stack.length - 1].indent) close();
    const top = stack[stack.length - 1];
    if (!top || it.indent > top.indent) open(it);
    else if (top.ordered !== it.ordered) { close(); open(it); }
    else parts.push('</li>', li(false));
    parts.push(it.text.split('\n').map(inlineHtml).join('<br>'));
  }
  while (stack.length) close();
  return { html: parts.join(''), next: i };
}

/**
 * Convert markdown to HTML for rich-text paste, so formatting renders instead
 * of raw markdown/asterisks. Paragraphs stay text with <br>s, the way a compose
 * field holds them; lists, headings, rules and code are real blocks, and the
 * blank lines beside a block are its margins.
 */
function toHtml(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const out = [];   // { block, html }
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      const body = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
      i++;
      out.push({ block: true, html: `<pre><code>${escHtml(body.join('\n'))}</code></pre>` });
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push({ block: true, html: '<hr>' }); i++; continue; }
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) { out.push({ block: true, html: `<h${h[1].length}>${inlineHtml(h[2])}</h${h[1].length}>` }); i++; continue; }
    if (LIST_ITEM.test(line)) {
      const list = listHtml(lines, i);
      out.push({ block: true, html: list.html });
      i = list.next;
      continue;
    }
    out.push({ block: false, html: inlineHtml(line) });
    i++;
  }

  // Text lines join with <br>; the blank lines that touch a block are dropped.
  let html = '';
  for (let k = 0; k < out.length;) {
    if (out[k].block) { html += out[k++].html; continue; }
    const run = [];
    while (k < out.length && !out[k].block) run.push(out[k++].html);
    if (k < out.length) while (run.length && !run[run.length - 1]) run.pop();
    if (html) while (run.length && !run[0]) run.shift();
    html += run.join('<br>');
  }
  return html;
}

/**
 * Convert AI command response markdown to the target app's format.
 * Only call this for AI command output, not user dictation.
 *
 * @param {string} text — markdown-formatted AI response
 * @param {string} appName — target app name (from _getFocusedAppName)
 * @returns {{ text: string, html: string|null, mode: string }}
 *   text: plain text version (for clipboard text format)
 *   html: HTML version (for clipboard HTML format, if applicable)
 *   mode: which mode was detected
 */
// Screen-text extraction artifacts the model can mirror back when asked to
// "use the same format as" something on screen: Slack renders @here as an
// inline pill, so extracted text glues it to the next word ("@hereDay 4");
// rendered bullet points extract as private-use-area glyphs (U+E000–U+F8FF)
// that display as tofu boxes everywhere else. Repair both before converting —
// mentions get their line break back, PUA glyphs become real bullets at line
// starts and are dropped elsewhere.
function _fixExtractionArtifacts(s) {
  return String(s)
    .replace(/(?<![\w.])@(here|channel|everyone)(?=[A-Z0-9])/g, '@$1\n')
    .replace(/^[ \t]*[\uE000-\uF8FF\uFFFD]+[ \t]*/gm, '- ')
    .replace(/[\uE000-\uF8FF\uFFFD]+/g, '');
}

/**
 * The HTML clipboard flavour only when the text has formatting to carry.
 *
 * The HTML we write names no font, and a browser fills that gap with ITS
 * default. Pasting a plain email reply into Gmail in Safari came out in Times,
 * larger than the compose text and double-spaced, beside Gmail's Arial. Plain
 * text takes on the editor's own font and size, so it is the right paste
 * whenever the HTML would add nothing but line breaks. Bold, lists and headings
 * still go as HTML — that is what the HTML is for.
 */
function htmlIfFormatted(text) {
  if (!text) return null;
  const html = toHtml(text);
  return html === escHtml(String(text).replace(/\r\n?/g, '\n')).replace(/\n/g, '<br>') ? null : html;
}

// ── Where formatted HTML keeps the field's font ──────────────────────────────
//
// The HTML names no font (it cannot know the field's), and what a field does
// with that depends on what reads the HTML. Chromium puts it into the field as
// it is, so the field's own font applies: checked with a real paste into a
// Gmail-styled editor. Safari lays it out in a page of its own first and
// pastes what that page shows, in that page's font: Times, 16px. Mail, Notes,
// TextEdit and Pages read HTML through the same kind of importer (Times 12),
// Word and Outlook through theirs (Times New Roman). So a command's answer
// goes as HTML only into a Chromium browser; everywhere else as plain text,
// which every field writes in its own font, list numbers and all.
//
// 2026-10-29, Gmail in Safari: an email with a numbered list came out in two
// fonts. Its paragraphs were Times at 16px; its list items, written as bare
// <li>s with no <ol> around them, lost their numbers and came out in Gmail's
// Arial, two blank lines apart.
//
// `program` names what is behind the field: the app's name on macOS ("Google
// Chrome", "Safari"), the program's file on Windows (…\chrome.exe), where the
// app name the paste has is often a tab's title. Unknown → plain text.
const CHROMIUM_APP = /^(google chrome( (beta|dev|canary))?|chromium|microsoft edge( (beta|dev|canary))?|brave browser( (beta|nightly))?|arc|vivaldi|opera( gx)?|comet|dia|thorium)$/i;
const CHROMIUM_EXE = /^(chrome|msedge|brave|vivaldi|opera|chromium|arc|thorium|comet|dia)$/i;

function keepsFieldFont(program) {
  const p = String(program || '').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').trim();
  if (!p) return false;
  if (/[\\/]/.test(p) || /\.exe$/i.test(p)) return CHROMIUM_EXE.test(p.split(/[\\/]/).pop().replace(/\.exe$/i, ''));
  return CHROMIUM_APP.test(p);
}

function convertForApp(text, appName, { program = appName } = {}) {
  if (!ENABLED || !text) return { text, html: null, mode: 'disabled' };
  text = _fixExtractionArtifacts(text);

  const mode = detectMode(appName);

  switch (mode) {
    case 'slack':
      // Slack accepts HTML clipboard — bold, italic, lists render correctly
      return { text: toSlack(text), html: toHtml(text), mode };
    case 'markdown_native':
      return { text, html: null, mode };
    case 'plain':
      // HTML so a rich-text field renders the formatting, but only when there
      // IS formatting (htmlIfFormatted) and only where the field keeps its own
      // font with it (keepsFieldFont).
      return { text: toPlain(text), html: keepsFieldFont(program) ? htmlIfFormatted(text) : null, mode };
    default:
      return { text, html: htmlIfFormatted(text), mode };
  }
}

module.exports = { convertForApp, detectMode, toSlack, toPlain, toHtml, htmlIfFormatted, keepsFieldFont };
