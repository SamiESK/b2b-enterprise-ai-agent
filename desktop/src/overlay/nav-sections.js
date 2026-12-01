/* ══ SIDEBAR SECTIONS ══
 * "The workspace and personalize and the admin section should be … you can
 * drag them around … to put them up or down, and you can … collapse them …
 * And for admin users, make the admin section be at the top." (2026-11-08)
 *
 * A section is its name and its pages (overlay.html .nav-section: ADMIN for a
 * company's admins, WORKSPACE, PERSONALIZE).
 *
 * - FOLD: a click on the name, or Enter / Space on it, folds the section to
 *   its name. The open page and a meeting being recorded or written stay in
 *   view (css/overlay/03-sidebar.css), so folding never hides where you are.
 * - MOVE: drag the name up or down; the other sections make room as it
 *   passes. Alt+↑ / Alt+↓ on the name does the same from the keyboard, and
 *   Escape during a drag puts it back where it was.
 * - ADMIN FIRST: the markup puts it first, so an admin who never moved a
 *   section sees it on top. An order saved before the person was an admin
 *   (it has no ADMIN in it) puts ADMIN on top as well.
 * - REMEMBERED on this computer (localStorage): the order of the sections
 *   the person could see, and which are folded.
 * - The collapsed rail shows every page: it has no names to unfold them by,
 *   and nothing on it can be dragged.
 */

/** The sections, in the markup's order: the order nobody has changed. */
export const SECTIONS = Object.freeze(['admin', 'workspace', 'personalize']);
export const ORDER_KEY = 'qm-nav-order';
export const FOLDED_KEY = 'qm-nav-folded';
/** How far the pointer moves before a press on a name is a drag, not a click. */
export const DRAG_START_PX = 4;
const SETTLE_MS = 180;

/**
 * The order to show, from the one saved. Pure. Unknown and repeated names are
 * dropped; ADMIN, when the saved order never had it, goes first; any other
 * section it lacks goes after the rest, in the markup's order.
 */
export function arrange(saved) {
  const out = [];
  for (const id of Array.isArray(saved) ? saved : []) {
    if (SECTIONS.includes(id) && !out.includes(id)) out.push(id);
  }
  if (!out.includes('admin')) out.unshift('admin');
  for (const id of SECTIONS) if (!out.includes(id)) out.push(id);
  return out;
}

/** `order` with `id` moved `by` places, never past either end. Pure. */
export function moveBy(order, id, by) {
  const from = order.indexOf(id);
  if (from < 0) return order.slice();
  const to = Math.max(0, Math.min(order.length - 1, from + by));
  const out = order.slice();
  out.splice(from, 1);
  out.splice(to, 0, id);
  return out;
}

/** The folded sections, from the list saved. Pure. */
export function foldedFrom(saved) {
  return Array.isArray(saved) ? SECTIONS.filter((id) => saved.includes(id)) : [];
}

/* ── The page ─────────────────────────────────────────────────────────────── */

const readKey = (key) => { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; } };
const writeKey = (key, v) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* the layout is kept for this session */ } };
const reducedMotion = () => { try { return !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches; } catch { return false; } };

const sectionsIn = (box) => [...box.children].filter((el) => el.classList.contains('nav-section'));
const idOf = (s) => s.dataset.section;
const labelOf = (s) => s.querySelector(':scope > .nav-section-label');
/** On screen: a section whose name is hidden (ADMIN for everyone but admins) is not. */
const shown = (s) => !s.hidden && !!labelOf(s) && !labelOf(s).hidden;
const shownOrder = (box) => sectionsIn(box).filter(shown).map(idOf);
const railOn = (box) => !!box.closest('.sidebar')?.classList.contains('collapsed');

function placeInOrder(box, order) {
  const byId = new Map(sectionsIn(box).map((s) => [idOf(s), s]));
  for (const id of order) { const s = byId.get(id); if (s) box.appendChild(s); }
}

/** Where `s` is drawn in the box: its place in the flow plus any shift on it. */
const drawnTop = (box, s) => s.getBoundingClientRect().top - box.getBoundingClientRect().top;

/**
 * Change the order, and let the sections that moved glide to their new places
 * (from where they are drawn, so a glide still running continues smoothly).
 */
function glide(box, change, except = null) {
  const from = new Map(sectionsIn(box).map((s) => [s, drawnTop(box, s)]));
  change();
  if (reducedMotion()) return;
  for (const s of sectionsIn(box)) {
    if (s === except || !shown(s)) continue;
    const dy = from.get(s) - s.offsetTop;
    if (!dy) continue;
    s.style.transition = 'none';
    s.style.transform = `translateY(${dy}px)`;
    void s.offsetHeight;   // take the shift before the glide starts
    s.style.transition = `transform ${SETTLE_MS}ms var(--ease)`;
    s.style.transform = '';
    s.addEventListener('transitionend', () => { if (!s.classList.contains('is-dragging')) s.style.transition = ''; }, { once: true });
  }
}

function setFolded(s, on) {
  s.classList.toggle('is-folded', on);
  labelOf(s)?.setAttribute('aria-expanded', on ? 'false' : 'true');
}

function toggle(box, s) {
  const fold = !s.classList.contains('is-folded');
  setFolded(s, fold);
  if (!fold && !reducedMotion()) {
    s.classList.add('is-unfolding');
    setTimeout(() => s.classList.remove('is-unfolding'), 260);
  }
  writeKey(FOLDED_KEY, sectionsIn(box).filter((x) => x.classList.contains('is-folded')).map(idOf));
}

function saveOrder(box) { writeKey(ORDER_KEY, shownOrder(box)); }

/** Lift `s` and let it follow the pointer; the others make room as it passes. */
function lift(box, s, startY) {
  const before = sectionsIn(box);
  const was = shownOrder(box).join();
  const grab = startY - s.getBoundingClientRect().top;   // where on the section it is held
  s.style.transition = 'none';
  s.classList.add('is-dragging');
  box.classList.add('is-sorting');
  document.documentElement.classList.add('qm-nav-sorting');

  const follow = (y) => {
    const top = y - box.getBoundingClientRect().top - grab;
    s.style.transform = `translateY(${top - s.offsetTop}px)`;
    return top;
  };
  const nextShown = () => { let n = s.nextElementSibling; while (n && !shown(n)) n = n.nextElementSibling; return n; };
  const settle = () => {
    box.classList.remove('is-sorting');
    document.documentElement.classList.remove('qm-nav-sorting');
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      s.classList.remove('is-dragging');
      s.style.transition = '';
      s.style.transform = '';
    };
    if (reducedMotion()) { end(); return; }
    s.style.transition = `transform ${SETTLE_MS}ms var(--ease)`;
    s.style.transform = '';
    s.addEventListener('transitionend', end, { once: true });
    setTimeout(end, SETTLE_MS + 80);
  };

  return {
    to(y) {
      const mid = follow(y) + s.offsetHeight / 2;
      // It goes before the first other section whose middle is below its own.
      let target = null;
      for (const x of sectionsIn(box)) {
        if (x === s || !shown(x)) continue;
        if (x.offsetTop + x.offsetHeight / 2 > mid) { target = x; break; }
      }
      if (target === nextShown()) return;
      glide(box, () => box.insertBefore(s, target), s);
      follow(y);
    },
    drop() {
      settle();
      if (shownOrder(box).join() !== was) saveOrder(box);
    },
    cancel() {
      glide(box, () => { for (const x of before) box.appendChild(x); }, s);
      settle();
    },
  };
}

function onPress(box, s, label, e) {
  if (e.button !== 0 || e.isPrimary === false || railOn(box)) return;
  const startX = e.clientX;
  const startY = e.clientY;
  let drag = null;
  let putBack = false;   // Escape put it back; the release that follows is not a click
  try { label.setPointerCapture?.(e.pointerId); } catch { /* the window still hears the pointer */ }

  const stop = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', cancel);
    window.removeEventListener('keydown', key, true);
    window.removeEventListener('blur', cancel);
  };
  // The click that ends a drag is not a fold. It comes in the same task as
  // the release, so the mark is gone before anything else could read it.
  const notAClick = () => {
    label.dataset.qmDragged = '1';
    setTimeout(() => { delete label.dataset.qmDragged; }, 0);
  };
  function move(ev) {
    if (putBack) return;
    if (!drag) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_START_PX) return;
      drag = lift(box, s, startY);
    }
    drag.to(ev.clientY);
  }
  function up() {
    stop();
    if (drag) { notAClick(); drag.drop(); } else if (putBack) notAClick();
  }
  function cancel() {
    stop();
    if (drag) drag.cancel();
  }
  function key(ev) {
    if (ev.key !== 'Escape' || !drag) return;
    ev.preventDefault();
    ev.stopPropagation();
    drag.cancel();
    drag = null;
    putBack = true;
  }
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', cancel);
  window.addEventListener('keydown', key, true);
  window.addEventListener('blur', cancel);
}

function wire(box, s) {
  const label = labelOf(s);
  if (!label || label.dataset.qmSection) return;
  label.dataset.qmSection = '1';
  label.setAttribute('role', 'button');
  label.tabIndex = 0;
  label.setAttribute('aria-expanded', s.classList.contains('is-folded') ? 'false' : 'true');
  label.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');

  label.addEventListener('click', () => {
    if (label.dataset.qmDragged) { delete label.dataset.qmDragged; return; }
    toggle(box, s);
  });
  label.addEventListener('keydown', (e) => {
    if (!e.altKey && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      toggle(box, s);
      return;
    }
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      const order = shownOrder(box);
      const next = moveBy(order, idOf(s), e.key === 'ArrowUp' ? -1 : 1);
      if (next.join() === order.join()) return;
      glide(box, () => placeInOrder(box, arrange(next)));
      saveOrder(box);
      label.focus();   // moving it in the page took the focus away
    }
  });
  label.addEventListener('pointerdown', (e) => onPress(box, s, label, e));
}

/** Put the sections in the remembered order, fold the remembered ones, and wire their names. */
export function initNavSections(box = document.getElementById('navSections')) {
  if (!box) return null;
  placeInOrder(box, arrange(readKey(ORDER_KEY)));
  const folded = foldedFrom(readKey(FOLDED_KEY));
  for (const s of sectionsIn(box)) {
    setFolded(s, folded.includes(idOf(s)));
    wire(box, s);
  }
  return box;
}

initNavSections();
