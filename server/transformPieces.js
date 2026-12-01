'use strict';

/**
 * transformPieces — a long transform, done in pieces (2026-11-08).
 *
 * "Remove the character cap to stop receiving the api errors and ai stream
 * errors … for both enterprise and the client consumer app." QuickDot and
 * Notes send a transform to /api/ai/quickdot (the app's lib/transformCommand.js
 * builds it: the instruction, "Text:", the text, then the output rules), and
 * the endpoint refused anything over 20,000 characters. Without that refusal a
 * long text met the other limit: an answer was at most TOKENS.sonnetStream
 * (8,192) tokens, about 30,000 characters (its model's own room since
 * 2026-11-09, answerRoom.js; the pieces stay as they are, each well inside
 * it), and a rewrite is as long as its
 * text. Polished in one request, a long selection would come back cut short,
 * and the cut answer is pasted OVER the person's text.
 *
 * So a text longer than one piece is changed piece by piece: split at
 * paragraph breaks (never inside a ``` block), each piece sent with the same
 * instruction and rules and one line saying it is part of a longer text, up
 * to three at once, and joined back in order with the breaks that were there.
 * Every piece's answer fits the reply with room to spare. A piece the model
 * declines (CANNOT_FULFILL) stays as it was; every piece declined is the
 * decline. All of it is ONE request: one QuickDot use counted, one cost line.
 */

/** The most text one piece carries: its answer, even three times as long
 *  (a translation, an expansion), stays inside the 8,192-token reply, and its
 *  request stays under the 20,000 characters a server from before this
 *  change refused. */
const PIECE_CHARS = 12000;
/** Pieces asked at once. */
const CONCURRENCY = 3;

const TEXT_AT = '\n\nText:\n';
const RULES_AT = '\n\n[Output rules:';
const DECLINE_RE = /^\s*CANNOT_FULFILL:/i;

/**
 * The parts of a transform command the app built, or null for any other
 * command (which is sent as it is). The rules are the LAST "[Output rules:"
 * block and the text starts after the FIRST "Text:" line, so a document that
 * has a "Text:" line of its own keeps it (an instruction is a short prompt;
 * the text is anything). Rebuilt as one piece, the parts are the command.
 * @returns {{ instruction: string, text: string, rules: string } | null}
 */
function parseTransform(command) {
  const s = String(command == null ? '' : command);
  const r = s.lastIndexOf(RULES_AT);
  if (r < 0 || !s.trimEnd().endsWith(']')) return null;
  const head = s.slice(0, r);
  const t = head.indexOf(TEXT_AT);
  if (t < 0) return null;
  return { instruction: head.slice(0, t), text: head.slice(t + TEXT_AT.length), rules: s.slice(r + 2) };
}

/** The command for piece `i` of `n` (0-based): the transform's own, with one line about the rest. */
function pieceCommand(parts, text, i, n) {
  const note = n > 1
    ? `\n\n(This is part ${i + 1} of ${n} of a longer text. Apply the instruction to this part only: the other parts are done separately and joined with it in order, so do not mention them, and add nothing before or after the result.)`
    : '';
  return `${parts.instruction}${note}${TEXT_AT}${text}\n\n${parts.rules}`;
}

// ── Splitting ────────────────────────────────────────────────────────────────

const FENCE_RE = /^\s{0,3}(```|~~~)/;
const BLANK_RE = /^[ \t]*$/;

/**
 * The text as blocks: [{ body, sep }], where sep is the run of blank lines
 * that followed the block. A blank line inside a ``` block is part of it.
 * Joined back (body + sep for each), the blocks ARE the text.
 */
function _blocks(text) {
  const lines = text.split(/(?<=\n)/);   // every line keeps its own \n
  const out = [];
  let body = '';
  let sep = '';
  let fence = false;
  for (const line of lines) {
    const bare = line.replace(/\r?\n$/, '');
    if (!fence && BLANK_RE.test(bare)) { sep += line; continue; }
    if (sep && body) { out.push({ body, sep }); body = ''; }
    else if (sep) { body = sep; }   // blank lines before the first block stay with it
    sep = '';
    if (FENCE_RE.test(bare)) fence = !fence;
    body += line;
  }
  if (body || sep) out.push({ body, sep });
  return out;
}

/** One block longer than `max`, as smaller runs: by lines, then sentences, then cut. */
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

/**
 * Units packed greedily into runs of at most `max` characters. `glued` units
 * (lines, sentences) carry their own whitespace; a run ends where it ended.
 */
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
  // A run that ends in whitespace hands it to the separator, so the answer's
  // own trimming cannot lose a line break or a space between two runs.
  return out.map((p) => { const m = p.text.match(/\s+$/); return m ? { text: p.text.slice(0, -m[0].length), sep: m[0] } : p; });
}

/**
 * `text` split into pieces of at most `max` characters, at paragraph breaks
 * where it can be: [{ text, sep }], sep the break that followed the piece.
 * Joined back (text + sep), the pieces are `text` exactly.
 */
function splitText(text, max = PIECE_CHARS) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return [{ text: s, sep: '' }];
  const pieces = [];
  let cur = null;   // { text, sep }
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
  // A piece that ends in whitespace hands it to its separator, as _pack does.
  return pieces.map((p) => { const m = p.text.match(/\s+$/); return m ? { text: p.text.slice(0, -m[0].length), sep: m[0] + p.sep } : p; });
}

// ── Running ──────────────────────────────────────────────────────────────────

const isDecline = (t) => DECLINE_RE.test(String(t || ''));
/** A piece's answer, without the blank lines the model put around it (its indentation stays). */
const _tidy = (t) => String(t || '').replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\s+$/, '');

/**
 * Change `parts.text` piece by piece. `runOne(command)` answers one piece:
 * { text, usage?, modelId?, modelUsed? }, and throws to fail the whole.
 * `shouldStop()` true starts no more pieces (the person left).
 * @returns {Promise<{ text: string, declined: boolean, pieces: Array<{ command: string, text: string, usage: any }>, modelId: string|null, modelUsed: string|null }>}
 */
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
