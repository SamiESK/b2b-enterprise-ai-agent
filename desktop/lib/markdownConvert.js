'use strict';


const ENABLED = process.env.MARKDOWN_CONVERT_ENABLED !== 'false';


const SLACK_RE      = /\bslack\b/i;
const MD_NATIVE_RE  = /\b(discord|reddit|github|gitlab|notion|obsidian|linear|joplin|typora|mark\s*text|stack\s*edit|teams)\b/i;

function detectMode(appName) {
  if (!appName) return 'plain';
  if (SLACK_RE.test(appName))     return 'slack';
  if (MD_NATIVE_RE.test(appName)) return 'markdown_native';
  return 'plain';
}


function toSlack(text) {
  let out = text;

  out = out.replace(/^#{1,6}\s+(.+)$/gm, '*$1*');

  out = out.replace(/\*\*(.+?)\*\*/g, '*$1*');

  out = out.replace(/__(.+?)__/g, '*$1*');

  out = out.replace(/~~(.+?)~~/g, '~$1~');

  out = out.replace(/^---+$/gm, '');

  out = out.replace(/\n{3,}/g, '\n\n');

  return out.trim();
}

function toPlain(text) {
  let out = text;

  const _fenced = [];
  out = out.replace(/^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm, (m, code) => {
    _fenced.push(code.replace(/\n$/, ''));
    return `\x00QMFENCE${_fenced.length - 1}\x00`;
  });

  out = out.replace(/^#{1,6}\s+/gm, '');

  out = out.replace(/\*\*(.+?)\*\*/g, '$1');
  out = out.replace(ITALIC_STAR, '$1');
  out = out.replace(/__(.+?)__/g, '$1');
  out = out.replace(ITALIC_UNDERSCORE, '$1');

  out = out.replace(/~~(.+?)~~/g, '$1');

  out = out.replace(/`([^`]+)`/g, '$1');

  out = out.replace(/^[ \t]*```[^\n]*$/gm, '');

  out = out.replace(/^---+$/gm, '');

  out = out.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');

  out = out.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1');

  out = out.replace(/\n{3,}/g, '\n\n');

  out = out.replace(/\x00QMFENCE(\d+)\x00/g, (m, i) => _fenced[+i]);

  return out.trim();
}

const ITALIC_STAR = /(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])/g;
const ITALIC_UNDERSCORE = /(?<![\w_])_(?![\s_])(.+?)(?<![\s_])_(?![\w_])/g;

const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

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
    if (/^\s{2,}\S/.test(lines[i])) { items[items.length - 1].text += '\n' + lines[i].trim(); i++; continue; }
    break;
  }

  const parts = [], stack = [];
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

function toHtml(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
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

function _fixExtractionArtifacts(s) {
  return String(s)
    .replace(/(?<![\w.])@(here|channel|everyone)(?=[A-Z0-9])/g, '@$1\n')
    .replace(/^[ \t]*[\uE000-\uF8FF\uFFFD]+[ \t]*/gm, '- ')
    .replace(/[\uE000-\uF8FF\uFFFD]+/g, '');
}

function htmlIfFormatted(text) {
  if (!text) return null;
  const html = toHtml(text);
  return html === escHtml(String(text).replace(/\r\n?/g, '\n')).replace(/\n/g, '<br>') ? null : html;
}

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
      return { text: toSlack(text), html: toHtml(text), mode };
    case 'markdown_native':
      return { text, html: null, mode };
    case 'plain':
      return { text: toPlain(text), html: keepsFieldFont(program) ? htmlIfFormatted(text) : null, mode };
    default:
      return { text, html: htmlIfFormatted(text), mode };
  }
}

module.exports = { convertForApp, detectMode, toSlack, toPlain, toHtml, htmlIfFormatted, keepsFieldFont };
