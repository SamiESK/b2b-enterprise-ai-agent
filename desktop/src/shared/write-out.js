/* ══ WRITE-OUT — what the AI wrote types itself in, as live meeting notes do ══
 *
 * 2026-11-05: "when updating notes in the main app or even in the strip, it
 * doesn't update the notes live in real time. I have to go back and go back to
 * the thing and see it change. … the same design we have for meeting notes in
 * live mode, where it writes out the words."
 *
 * write(html) puts the new content in place at once, so the DOM's structure is
 * final from the first frame. Then it blanks the text that is new and reveals
 * it a few characters a frame behind the meeting page's caret (the "Comet":
 * .qm-write-caret, one rule with .lm-caret in css/write-out.css).
 *
 * Only what changed is typed. The text is compared run by run (text nodes), as
 * a common start and a common end: an append types its new lines at the end,
 * an edit in the middle types in place, a rewrite types it all. A run that only
 * grew (a sentence added to a paragraph) keeps its old part and types the rest.
 * Whole runs, not characters: a character diff across two paragraphs leaves
 * "Ca" in one and "rs" in the other until the typing joins them.
 *
 * A block that holds nothing but new text stays hidden until the typing gets
 * to it ([data-qm-write-pending]), so ten new bullets do not show as ten empty
 * markers first.
 *
 * Nothing half-typed ever leaves it. A key, a click, a paste, a drop, an IME
 * and dictation's insert (qm:before-insert, lib/ownFieldDictation.js) finish
 * it first, so the user's edit lands on the whole text; final() is the content
 * as it will be, for a save that runs while it types. A hidden window gets the
 * whole text at once.
 *
 * Pace: the meeting page's (src/overlay/meetings.js _lmTypePump): every 16 ms,
 * max(2, ceil(backlog / 120)) characters, so any change is written in about
 * two seconds. Pure DOM, no IPC; tested in __tests__/write-out.test.js.
 */

export const CARET_CLASS = 'qm-write-caret';
export const PENDING_ATTR = 'data-qm-write-pending';
export const WRITING_CLASS = 'qm-writing';
/** Dispatched on the focused field before something other than a key inserts text. */
export const BEFORE_INSERT_EVENT = 'qm:before-insert';

const TICK_MS = 16;
const TICKS = 120;
const MIN_PER_TICK = 2;
const SHOW_TEXT = 4;   // NodeFilter.SHOW_TEXT
const STOPS = ['keydown', 'mousedown', 'paste', 'cut', 'drop', 'compositionstart', 'beforeinput', BEFORE_INSERT_EVENT];

/** Text runs that show something: whitespace between blocks is layout, not words. */
function runs(root) {
  const out = [];
  const walk = root.ownerDocument.createTreeWalker(root, SHOW_TEXT);
  while (walk.nextNode()) {
    const n = walk.currentNode;
    if (n.nodeValue && n.nodeValue.trim()) out.push(n);
  }
  return out;
}

/**
 * Which runs of the new content to type: those between the longest common
 * start and the longest common end of the two lists of run texts. `keep`:
 * the first changed run only grew, and its first `keep` characters stay.
 * Pure.
 * @param {string[]} prev  the runs on screen before
 * @param {string[]} next  the runs of the new content
 * @returns {{ from: number, to: number, keep: number }}  type next[from, to)
 */
export function changedRuns(prev, next) {
  const a = Array.isArray(prev) ? prev : [];
  const b = Array.isArray(next) ? next : [];
  const most = Math.min(a.length, b.length);
  let from = 0;
  while (from < most && a[from] === b[from]) from++;
  let tail = 0;
  while (tail < most - from && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const to = b.length - tail;
  let keep = 0;
  if (from < to && from < a.length - tail && a[from] && b[from].length > a[from].length && b[from].startsWith(a[from])) {
    keep = a[from].length;
  }
  return { from, to, keep };
}

/** Where the caret is, as characters into `root`'s text; null when it is not in it. */
function caretIn(root) {
  const doc = root.ownerDocument;
  const sel = doc.getSelection ? doc.getSelection() : null;
  if (!sel || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  if (!root.contains(r.endContainer)) return null;
  const pre = doc.createRange();
  pre.selectNodeContents(root);
  pre.setEnd(r.endContainer, r.endOffset);
  const at = pre.toString().length;
  return { at, end: at >= (root.textContent || '').length };
}

/** Put the caret back: at the end if it was at the end, else as many characters in.
 *  Only while the field still has the focus; the user's selection elsewhere is theirs. */
function putCaret(root, saved) {
  if (!saved) return;
  const doc = root.ownerDocument;
  const active = doc.activeElement;
  if (!active || !(active === root || root.contains(active))) return;
  const sel = doc.getSelection ? doc.getSelection() : null;
  if (!sel) return;
  const total = (root.textContent || '').length;
  let want = saved.end ? total : Math.min(saved.at, total);
  const walk = doc.createTreeWalker(root, SHOW_TEXT);
  let node = null;
  while (walk.nextNode()) {
    const n = walk.currentNode;
    if (want <= n.nodeValue.length) { node = n; break; }
    want -= n.nodeValue.length;
  }
  const r = doc.createRange();
  if (node) r.setStart(node, want); else r.selectNodeContents(root);
  r.collapse(!!node);
  try { sel.removeAllRanges(); sel.addRange(r); } catch { /* a range the page refuses: the caret stays put */ }
}

const NOOP = { write() { return false; }, finish() { return false; }, get active() { return false; }, final() { return null; } };

/**
 * One writer per element whose content it replaces.
 * @param {HTMLElement} root
 * @param {object} [o]
 * @param {HTMLElement} [o.scroller]  what scrolls to keep the typing in view (default: root)
 * @param {() => boolean} [o.hidden]   true → no animation (default: document.hidden)
 */
export function createWriteOut(root, {
  scroller = root,
  hidden = () => !!(typeof document !== 'undefined' && document.hidden),
  setInterval: setIv = (fn, ms) => setInterval(fn, ms),
  clearInterval: clearIv = (t) => clearInterval(t),
} = {}) {
  if (!root || !root.ownerDocument) return NOOP;
  const doc = root.ownerDocument;
  let job = null;

  function finish() {
    if (!job) return false;
    const j = job;
    job = null;
    clearIv(j.timer);
    for (const p of j.parts) p.node.nodeValue = p.text;
    for (const el of j.pending) el.removeAttribute(PENDING_ATTR);
    j.caret.remove();
    root.classList.remove(WRITING_CLASS);
    try { root.normalize(); } catch { /* split text left as two runs reads the same */ }
    putCaret(root, j.saved);
    return true;
  }

  // Anything the user does to the field finishes the writing first, so their
  // key or click lands on the whole text, never on a half-typed one.
  for (const type of STOPS) root.addEventListener(type, () => { finish(); }, true);
  const stopFollowing = () => { if (job) job.follow = false; };
  if (scroller) {
    scroller.addEventListener('wheel', stopFollowing, { passive: true });
    scroller.addEventListener('touchstart', stopFollowing, { passive: true });
  }
  try { doc.addEventListener('visibilitychange', () => { if (hidden()) finish(); }); } catch { /* no document events: write() checks hidden() itself */ }

  function follow(j) {
    if (!j.follow || !scroller || !j.caret.isConnected) return;
    const c = j.caret.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    if (!s.height) return;
    if (c.bottom > s.bottom - 16) scroller.scrollTop += c.bottom - s.bottom + 16;
    else if (c.top < s.top) scroller.scrollTop -= s.top - c.top + 16;
  }

  /**
   * Show `html` in the element; what is new types itself in.
   * @param {string} html
   * @param {{ animate?: boolean }} [opts]  false: the whole text at once (the caret kept)
   * @returns {boolean} whether it is typing
   */
  function write(html, { animate = true } = {}) {
    finish();
    const saved = caretIn(root);
    const before = runs(root).map((n) => n.nodeValue);
    root.innerHTML = html == null ? '' : String(html);
    if (!animate || hidden()) { putCaret(root, saved); return false; }

    const nodes = runs(root);
    const { from, to, keep } = changedRuns(before, nodes.map((n) => n.nodeValue));
    if (from >= to) { putCaret(root, saved); return false; }
    const typed = nodes.slice(from, to);
    if (keep > 0) typed[0] = typed[0].splitText(keep);
    const parts = typed.map((node) => ({ node, text: node.nodeValue }));

    // Blocks with nothing but new text wait, hidden, until the typing reaches
    // them. Read before the text is blanked: a blank run is not a run.
    const typedSet = new Set(typed);
    const allNew = new Map();
    const isAllNew = (el) => {
      if (!allNew.has(el)) {
        const rs = runs(el);
        allNew.set(el, rs.length > 0 && rs.every((n) => typedSet.has(n)));
      }
      return allNew.get(el);
    };
    const pending = [];
    for (const node of typed) {
      for (let el = node.parentElement; el && el !== root && isAllNew(el); el = el.parentElement) {
        if (!el.hasAttribute(PENDING_ATTR)) { el.setAttribute(PENDING_ATTR, ''); pending.push(el); }
      }
    }
    for (const p of parts) p.node.nodeValue = '';

    const caret = doc.createElement('span');
    caret.className = CARET_CLASS;
    caret.setAttribute('contenteditable', 'false');
    caret.setAttribute('aria-hidden', 'true');
    root.classList.add(WRITING_CLASS);

    const total = parts.reduce((s, p) => s + p.text.length, 0);
    const perTick = Math.max(MIN_PER_TICK, Math.ceil(total / TICKS));
    const reveal = (node) => {
      for (let el = node.parentElement; el && el !== root; el = el.parentElement) {
        if (el.hasAttribute(PENDING_ATTR)) el.removeAttribute(PENDING_ATTR);
      }
    };
    let pi = 0;
    let ci = 0;
    reveal(parts[0].node);
    parts[0].node.parentNode.insertBefore(caret, parts[0].node.nextSibling);

    // html: the final markup, for final() while the text is still blank.
    const j = { parts, pending, caret, saved, html: html == null ? '' : String(html), follow: true, timer: null };
    job = j;
    follow(j);
    j.timer = setIv(() => {
      if (job !== j) return;
      let left = perTick;
      while (left > 0 && pi < parts.length) {
        const p = parts[pi];
        if (!p.node.parentNode) { finish(); return; }   // the content was replaced under it
        if (ci === 0) reveal(p.node);
        const take = Math.min(left, p.text.length - ci);
        ci += take;
        left -= take;
        p.node.nodeValue = p.text.slice(0, ci);
        p.node.parentNode.insertBefore(caret, p.node.nextSibling);   // the caret rides the typing
        if (ci >= p.text.length) { pi++; ci = 0; }
      }
      follow(j);
      if (pi >= parts.length) finish();
    }, TICK_MS);
    return true;
  }

  return {
    write,
    /** Show everything now. Returns whether anything was still typing. */
    finish,
    get active() { return !!job; },
    /** The content as it is once written: the element itself, or (while it
     *  types) a copy of the final markup, so a save never reads half a word. */
    final() {
      if (!job) return root;
      const el = doc.createElement('div');
      el.innerHTML = job.html;
      return el;
    },
  };
}
