'use strict';

/**
 * answerContinue — an answer that reached the length limit for one reply, and
 * the rest of it on request (2026-11-09).
 *
 * An answer was at most TOKENS.sonnetStream (8,192) tokens, about 25,000 to
 * 30,000 characters. One that got there simply stopped, mid-sentence if that
 * is where it was: no error, no notice, nothing to read the rest from. Asked
 * "fix both", the owner chose: say when one was cut, with a way to continue it.
 * Since the same day an answer has its model's own room (answerRoom.js: 16K to
 * 128K tokens), so a cut is rare; when one comes, all of this still holds.
 *
 *   · The stream says it (openrouterClient and the direct providers, when the
 *     caller asks with reportCut): the command route marks the answer's done
 *     event `cut: true`, and `continuable` says whether going on can finish it
 *     (cutWhere below). A [FILE] cut is finished in rounds already
 *     (fileInPieces.js) and is not marked.
 *   · Continue is a /command request with `continueAnswer: true`. Its text is
 *     CONTINUE_INSTRUCTION, never the client's words, so no word list in the
 *     route reads a click as a request for something else. The answer being
 *     continued comes from the client's thread (the desktop) or the saved
 *     conversation (the phone, which sends none), and goes back to the model
 *     whole, like every earlier message since the same day (conversationHistory
 *     .js; an earlier helper sent its start and end, when history kept only a
 *     message's first 10,000 characters). Past what the model reads,
 *     historyFit.js keeps its end, which is where it goes on from.
 *   · The model repeats the answer's last few words and goes on; createJoiner
 *     finds that repeat and sends only what is new, so the two halves read as
 *     one. The rest joins the same answer in the saved conversation
 *     (db/messages.js appendToLastAnswer).
 */

const { normalizeControlMarkers } = require('./controlMarkers');

/**
 * The request a continuation sends to the model. Worded so the route's word
 * lists find nothing in it (no web, file, note, meeting, mail or reminder
 * words; answer-continue.test.js holds that), and the route guards the
 * decisions that matter besides.
 */
const CONTINUE_INSTRUCTION = 'Your last answer was cut off: it reached the length limit for one answer. '
  + 'Pick it up exactly where it stopped. Begin by repeating its final few words exactly as they appear '
  + '(if the last word was cut in half, repeat that half and complete the word), then carry on to the end. '
  + 'Do not go back over anything else, and begin with nothing else: no greeting, no apology, no comment about the cut. '
  + 'Keep the same format, so an open list, table, code block or [DRAFT] block goes on as it was.';

// Blocks whose action runs from the first answer's own text: one cut inside
// can be written out by a continuation, but its note, reminder or rule would
// not be made, so the answer is said to be cut and not offered a Continue.
const ACTION_TAGS = ['REMINDER', 'IMAGES', 'NOTE_CREATE', 'NOTE_UPDATE', 'NOTE_DELETE',
  'RULE_SUGGEST', 'RULE_CREATE', 'RULE_UPDATE', 'RULE_DELETE', 'DICT_ADD', 'TASK', 'TASK_STOP', 'TASK_UPDATE'];

const _open = (s, tag) => s.lastIndexOf(`[${tag}]`) > s.lastIndexOf(`[/${tag}]`);

/**
 * Where an answer stopped: 'text' (prose, a list, a table, code or a draft,
 * which a continuation finishes), 'file' (a [FILE] block, finished in rounds
 * by fileInPieces), 'block' (an action block or ACTION_JSON line, which going
 * on would write out without doing).
 */
function cutWhere(text) {
  const s = normalizeControlMarkers(String(text || ''));
  if (_open(s, 'FILE')) return 'file';
  if (ACTION_TAGS.some((t) => _open(s, t))) return 'block';
  const lastLine = s.slice(s.lastIndexOf('\n') + 1);
  if (/^\s*ACTION_JSON\s*:/.test(lastLine)) return 'block';
  return 'text';
}

/** The thread's last answer and the request it answered, or null when the
 *  thread does not end with an answer. */
function lastExchange(history) {
  const h = Array.isArray(history) ? history.filter((m) => m && (m.role === 'user' || m.role === 'assistant')) : [];
  const last = h[h.length - 1];
  if (!last || last.role !== 'assistant' || typeof last.content !== 'string' || !last.content.trim()) return null;
  let request = '';
  for (let i = h.length - 2; i >= 0; i--) {
    if (h[i].role !== 'user') continue;
    const c = h[i].content;
    request = typeof c === 'string' ? c
      : (Array.isArray(c) ? c.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ') : '');
    break;
  }
  return { answer: last.content, request: String(request || '') };
}

// Whitespace runs as one space, with each kept character's place in the
// original: the model's repeat may break its line where the answer did not.
function _squash(s) {
  let out = '';
  const at = [];
  let ws = false;
  for (let i = 0; i < s.length; i++) {
    if (/\s/.test(s[i])) { if (!ws) { out += ' '; at.push(i); ws = true; } }
    else { out += s[i]; at.push(i); ws = false; }
  }
  return { out, at };
}

// No repeat found: the model began where the answer stopped. A space between
// words, a line break before a list item or heading, nothing before punctuation.
function _plainJoin(cut, head) {
  const h = head.replace(/^[ \t]+/, '');
  if (!h || /\s$/.test(cut) || /^\s/.test(h)) return h;
  if (/^[.,;:!?)\]}'"”’…]/.test(h)) return h;
  if (/^(?:[-*+] |\d+[.)] |#{1,6} |\||```|> )/.test(h)) return `\n${h}`;
  return ` ${h}`;
}

/**
 * The new text in a continuation's opening `head`: what follows its repeat of
 * the cut answer's last words. The longest end of the answer (8 to 80
 * characters, whitespace aside) found in the first 320 characters of the head
 * marks the repeat; without one, the head joins as _plainJoin says.
 */
function joinAt(cutText, head, { maxNeedle = 80, minNeedle = 8, within = 320 } = {}) {
  const cut = String(cutText || '');
  const h = String(head || '');
  const t = _squash(cut.slice(-400).replace(/\s+$/, '')).out;
  const hs = _squash(h);
  for (let n = Math.min(maxNeedle, t.length); n >= minNeedle; n--) {
    const needle = t.slice(-n);
    const k = hs.out.indexOf(needle);
    if (k < 0 || k > within) continue;
    let rest = h.slice(hs.at[k + n - 1] + 1);
    if (/\s$/.test(cut)) rest = rest.replace(/^[ \t]+/, '');
    return rest;
  }
  return _plainJoin(cut, h);
}

/**
 * The continuation's stream, its repeat taken out: push() each chunk and send
 * what it returns ('' while the opening is still being read, up to
 * `holdChars`), then send end() once the stream is done.
 */
function createJoiner(cutText, { holdChars = 400 } = {}) {
  let buf = '';
  let done = false;
  return {
    push(chunk) {
      if (done) return String(chunk || '');
      buf += String(chunk || '');
      if (buf.length < holdChars) return '';
      done = true;
      return joinAt(cutText, buf);
    },
    end() {
      if (done) return '';
      done = true;
      return buf ? joinAt(cutText, buf) : '';
    },
  };
}

module.exports = {
  CONTINUE_INSTRUCTION, ACTION_TAGS,
  cutWhere, lastExchange, joinAt, createJoiner,
};
