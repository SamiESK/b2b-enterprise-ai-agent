
export const SECTIONS = Object.freeze(['admin', 'workspace', 'personalize']);
export const ORDER_KEY = 'qm-nav-order';
export const FOLDED_KEY = 'qm-nav-folded';
export const DRAG_START_PX = 4;
const SETTLE_MS = 180;

export function arrange(saved) {
  const out = [];
  for (const id of Array.isArray(saved) ? saved : []) {
    if (SECTIONS.includes(id) && !out.includes(id)) out.push(id);
  }
  if (!out.includes('admin')) out.unshift('admin');
  for (const id of SECTIONS) if (!out.includes(id)) out.push(id);
  return out;
}

export function moveBy(order, id, by) {
  const from = order.indexOf(id);
  if (from < 0) return order.slice();
  const to = Math.max(0, Math.min(order.length - 1, from + by));
  const out = order.slice();
  out.splice(from, 1);
  out.splice(to, 0, id);
  return out;
}

export function foldedFrom(saved) {
  return Array.isArray(saved) ? SECTIONS.filter((id) => saved.includes(id)) : [];
}


const readKey = (key) => { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; } };
const writeKey = (key, v) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch { } };
const reducedMotion = () => { try { return !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches; } catch { return false; } };

const sectionsIn = (box) => [...box.children].filter((el) => el.classList.contains('nav-section'));
const idOf = (s) => s.dataset.section;
const labelOf = (s) => s.querySelector(':scope > .nav-section-label');
const shown = (s) => !s.hidden && !!labelOf(s) && !labelOf(s).hidden;
const shownOrder = (box) => sectionsIn(box).filter(shown).map(idOf);
const railOn = (box) => !!box.closest('.sidebar')?.classList.contains('collapsed');

function placeInOrder(box, order) {
  const byId = new Map(sectionsIn(box).map((s) => [idOf(s), s]));
  for (const id of order) { const s = byId.get(id); if (s) box.appendChild(s); }
}

const drawnTop = (box, s) => s.getBoundingClientRect().top - box.getBoundingClientRect().top;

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
    void s.offsetHeight;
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

function lift(box, s, startY) {
  const before = sectionsIn(box);
  const was = shownOrder(box).join();
  const grab = startY - s.getBoundingClientRect().top;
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
  let putBack = false;
  try { label.setPointerCapture?.(e.pointerId); } catch { }

  const stop = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', cancel);
    window.removeEventListener('keydown', key, true);
    window.removeEventListener('blur', cancel);
  };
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
      label.focus();
    }
  });
  label.addEventListener('pointerdown', (e) => onPress(box, s, label, e));
}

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
