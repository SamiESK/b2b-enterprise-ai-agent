'use strict';


const PIECE_CHARS = 12000;
const CONCURRENCY = 3;

const TEXT_AT = '\n\nText:\n';
const RULES_AT = '\n\n[Output rules:';
const DECLINE_RE = /^\s*CANNOT_FULFILL:/i;

function parseTransform(command) {
  const s = String(command == null ? '' : command);
  const r = s.lastIndexOf(RULES_AT);
  if (r < 0 || !s.trimEnd().endsWith(']')) return null;
  const head = s.slice(0, r);
  const t = head.indexOf(TEXT_AT);
  if (t < 0) return null;
  return { instruction: head.slice(0, t), text: head.slice(t + TEXT_AT.length), rules: s.slice(r + 2) };
}

function pieceCommand(parts, text, i, n) {
  const note = n > 1
    ? `\n\n(This is part ${i + 1} of ${n} of a longer text. Apply the instruction to this part only: the other parts are done separately and joined with it in order, so do not mention them, and add nothing before or after the result.)`
    : '';
  return `${parts.instruction}${note}${TEXT_AT}${text}\n\n${parts.rules}`;
}


const FENCE_RE = /^\s{0,3}(```|~~~)/;
const BLANK_RE = /^[ \t]*$/;

function _blocks(text) {
  const lines = text.split(/(?<=\n)/);
  const out = [];
  let body = '';
  let sep = '';
  let fence = false;
  for (const line of lines) {
    const bare = line.replace(/\r?\n$/, '');
    if (!fence && BLANK_RE.test(bare)) { sep += line; continue; }
    if (sep && body) { out.push({ body, sep }); body = ''; }
    else if (sep) { body = sep; }
    sep = '';
    if (FENCE_RE.test(bare)) fence = !fence;
    body += line;
  }
  if (body || sep) out.push({ body, sep });
  return out;
}

function _smaller(body, max) {
  if (body.length <= max) return [{ text: body, sep: '' }];
  const byLine = body.split(/(?<=\n)/);
  if (byLine.length > 1) return _pack(byLine.map((l) => ({ text: l, sep: '' })), max, true);
  const bySentence = body.split(/(?<=[.!?。！？])(?=\s)/);
  if (bySentence.length > 1) return _pack(bySentence.map((s) => ({ text: s, sep: '' })), max, true);
  const out = [];
  for (let i = 0; i < body.length; i += max) out.push({ text: body.slice(i, i + max), sep: '' });
  return out;
}

function _pack(units, max, glued) {
  const out = [];
  let cur = '';
  for (const u of units) {
    if (u.text.length > max) {
      if (cur) { out.push({ text: cur, sep: '' }); cur = ''; }
      for (const s of _smaller(u.text, max)) out.push(s);
      continue;
    }
    if (cur && cur.length + u.text.length > max) { out.push({ text: cur, sep: '' }); cur = ''; }
    cur += u.text;
  }
  if (cur) out.push({ text: cur, sep: '' });
  if (!glued) return out;
  return out.map((p) => { const m = p.text.match(/\s+$/); return m ? { text: p.text.slice(0, -m[0].length), sep: m[0] } : p; });
}

function splitText(text, max = PIECE_CHARS) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return [{ text: s, sep: '' }];
  const pieces = [];
  let cur = null;
  for (const b of _blocks(s)) {
    if (b.body.length > max) {
      if (cur) { pieces.push(cur); cur = null; }
      const runs = _smaller(b.body, max);
      runs[runs.length - 1] = { text: runs[runs.length - 1].text, sep: runs[runs.length - 1].sep + b.sep };
      pieces.push(...runs);
      continue;
    }
    if (cur && cur.text.length + cur.sep.length + b.body.length > max) { pieces.push(cur); cur = null; }
    cur = cur ? { text: cur.text + cur.sep + b.body, sep: b.sep } : { text: b.body, sep: b.sep };
  }
  if (cur) pieces.push(cur);
  return pieces.map((p) => { const m = p.text.match(/\s+$/); return m ? { text: p.text.slice(0, -m[0].length), sep: m[0] + p.sep } : p; });
}


const isDecline = (t) => DECLINE_RE.test(String(t || ''));
const _tidy = (t) => String(t || '').replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\s+$/, '');

async function runInPieces(parts, runOne, { max = PIECE_CHARS, concurrency = CONCURRENCY, shouldStop = () => false } = {}) {
  const pieces = splitText(parts.text, max);
  const real = pieces.map((p) => !!p.text.trim());
  const n = real.filter(Boolean).length;
  const index = [];
  for (let i = 0, k = 0; i < pieces.length; i++) index.push(real[i] ? k++ : -1);
  const answers = new Array(pieces.length).fill(null);
  const asked = [];
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < pieces.length && !shouldStop()) {
      const i = next++;
      if (!real[i]) continue;
      const command = pieceCommand(parts, pieces[i].text, index[i], n);
      try {
        const r = (await runOne(command)) || {};
        answers[i] = r;
        asked[index[i]] = { command, text: String(r.text || ''), usage: r.usage || null, modelId: r.modelId || null, modelUsed: r.modelUsed || null };
      } catch (err) { failed = true; throw err; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, n)) }, worker));
  const done = asked.filter(Boolean);
  const first = done[0] || {};
  const declines = pieces.filter((p, i) => real[i] && answers[i] && isDecline(answers[i].text)).length;
  if (n && declines === n) {
    const raw = (answers.find((a) => a && isDecline(a.text)) || {}).text || '';
    return { text: raw, declined: true, pieces: done, modelId: first.modelId || null, modelUsed: first.modelUsed || null };
  }
  const text = pieces.map((p, i) => {
    const a = answers[i];
    const out = !real[i] || !a || isDecline(a.text) ? p.text : _tidy(a.text);
    return out + p.sep;
  }).join('');
  return { text, declined: false, pieces: done, modelId: first.modelId || null, modelUsed: first.modelUsed || null };
}

module.exports = { PIECE_CHARS, CONCURRENCY, parseTransform, pieceCommand, splitText, runInPieces, isDecline };
