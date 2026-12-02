
export const CARET_CLASS = 'qm-write-caret';
export const PENDING_ATTR = 'data-qm-write-pending';
export const WRITING_CLASS = 'qm-writing';
export const BEFORE_INSERT_EVENT = 'qm:before-insert';

const TICK_MS = 16;
const TICKS = 120;
const MIN_PER_TICK = 2;
const SHOW_TEXT = 4;
const STOPS = ['keydown', 'mousedown', 'paste', 'cut', 'drop', 'compositionstart', 'beforeinput', BEFORE_INSERT_EVENT];

function runs(root) {
  const out = [];
  const walk = root.ownerDocument.createTreeWalker(root, SHOW_TEXT);
  while (walk.nextNode()) {
    const n = walk.currentNode;
    if (n.nodeValue && n.nodeValue.trim()) out.push(n);
  }
  return out;
}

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
  try { sel.removeAllRanges(); sel.addRange(r); } catch { }
}

const NOOP = { write() { return false; }, finish() { return false; }, get active() { return false; }, final() { return null; } };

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
    try { root.normalize(); } catch { }
    putCaret(root, j.saved);
    return true;
  }

  for (const type of STOPS) root.addEventListener(type, () => { finish(); }, true);
  const stopFollowing = () => { if (job) job.follow = false; };
  if (scroller) {
    scroller.addEventListener('wheel', stopFollowing, { passive: true });
    scroller.addEventListener('touchstart', stopFollowing, { passive: true });
  }
  try { doc.addEventListener('visibilitychange', () => { if (hidden()) finish(); }); } catch { }

  function follow(j) {
    if (!j.follow || !scroller || !j.caret.isConnected) return;
    const c = j.caret.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    if (!s.height) return;
    if (c.bottom > s.bottom - 16) scroller.scrollTop += c.bottom - s.bottom + 16;
    else if (c.top < s.top) scroller.scrollTop -= s.top - c.top + 16;
  }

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

    const j = { parts, pending, caret, saved, html: html == null ? '' : String(html), follow: true, timer: null };
    job = j;
    follow(j);
    j.timer = setIv(() => {
      if (job !== j) return;
      let left = perTick;
      while (left > 0 && pi < parts.length) {
        const p = parts[pi];
        if (!p.node.parentNode) { finish(); return; }
        if (ci === 0) reveal(p.node);
        const take = Math.min(left, p.text.length - ci);
        ci += take;
        left -= take;
        p.node.nodeValue = p.text.slice(0, ci);
        p.node.parentNode.insertBefore(caret, p.node.nextSibling);
        if (ci >= p.text.length) { pi++; ci = 0; }
      }
      follow(j);
      if (pi >= parts.length) finish();
    }, TICK_MS);
    return true;
  }

  return {
    write,
    finish,
    get active() { return !!job; },
    final() {
      if (!job) return root;
      const el = doc.createElement('div');
      el.innerHTML = job.html;
      return el;
    },
  };
}
