/* ══ SCREEN CONTEXT MENU ══ (a company's app only — ADR 0037, addendum 2026-11-06)
 *
 * In a company's app the screen-context chip opens this instead of flipping:
 * what screen context does, whether it is on, and Turn on / Turn off. When an
 * admin locked it, "Set by your admin" and nothing to press. QuickMind's own
 * app keeps the chip's one-click toggle and never opens this.
 *
 * Since 2026-11-07 a company's chip shows only while screen context is on
 * (showsScreenChip), so the menu opens on "on": Turn off, or who locked it.
 * Off, the chip is gone, and Settings › Assistant turns it back on.
 *
 *   openScreenContextMenu({ anchor, on, locked, company, onSet }) → close()
 *
 * One menu for the strip and the main window's composer: they used to be two
 * copies of one chip and drifted. Everything shown goes in as text.
 */

const STYLE_ID = 'qm-scm-style';
// no-drag: a window's drag region (the strip's header) swallows the mouse
// even under an element painted over it. The strip also keeps the window
// taking the mouse over this menu (src/strip/takes-mouse.js); without that the
// window went click-through under it and the menu read as frozen (2026-11-07).
const CSS = `
.qm-scm { -webkit-app-region: no-drag; position: fixed; z-index: 2147483000; box-sizing: border-box; width: 272px; max-width: calc(100vw - 16px);
  padding: 14px; border-radius: 12px; background: #1F2028; border: 1px solid rgba(255,255,255,0.12);
  box-shadow: 0 12px 30px rgba(0,0,0,0.45); color: rgba(255,255,255,0.95); font: 13px/1.5 inherit;
  display: flex; flex-direction: column; gap: 8px; animation: qmScmIn .14s ease-out; }
@keyframes qmScmIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .qm-scm { animation: none; } }
.qm-scm__title { font-size: 14px; font-weight: 600; }
.qm-scm__body { font-size: 13px; color: rgba(255,255,255,0.66); }
.qm-scm__btn { align-self: flex-start; min-height: 34px; padding: 0 14px; border-radius: 9px; border: 0; cursor: pointer;
  font: inherit; font-size: 13px; font-weight: 600; background: #2563EB; color: #fff; }
.qm-scm__btn:hover { background: #1d4ed8; }
.qm-scm__btn--quiet { background: rgba(255,255,255,0.08); color: rgba(255,255,255,0.92); border: 1px solid rgba(255,255,255,0.12); }
.qm-scm__btn--quiet:hover { background: rgba(255,255,255,0.12); }
.qm-scm__btn:focus-visible { outline: 2px solid rgba(99,140,255,0.8); outline-offset: 2px; }
.qm-scm__lock { display: flex; align-items: center; gap: 6px; font-size: 12px; color: rgba(255,255,255,0.78); }
`;

const LOCK_SVG = '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

let _open = null;

function _style() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = CSS;
  document.head.appendChild(s);
}

/** What the menu says, from the state alone (tested on its own). */
export function menuText({ on, locked, company }) {
  const who = String(company || '').trim() || 'The assistant';
  return {
    title: on ? 'Screen context is on' : 'Screen context is off',
    body: on
      ? `${who} reads the window in front when you ask it something.`
      : `${who} won't look at your screen when you ask it something.`,
    action: locked ? null : (on ? 'Turn off' : 'Turn on'),
    lock: locked ? 'Set by your admin' : null,
  };
}

/**
 * Whether the Screen Context chip is shown at all (strip and main window).
 * A company's app shows none while screen context is off (2026-11-07): the
 * admins turned it off, and a chip there only invites a click into what the
 * company does not use. A person who may turn it on does so in Settings ›
 * Assistant; the chip comes back with it. QuickMind's own app always shows
 * its one-click toggle.
 */
export function showsScreenChip({ active, on }) {
  return !active || !!on;
}

/** The chip's words in a company's app: who set it, when an admin locked it.
 *  (The Off forms are no longer drawn: the chip hides while it is off.) */
export function chipLabel({ on, locked }) {
  if (on) return locked ? 'Screen Context · Set by your admin' : 'Screen Context';
  return locked ? 'Screen Context · Off · Set by your admin' : 'Screen Context · Off';
}

/** Close the menu if one is open. */
export function closeScreenContextMenu() {
  if (_open) _open();
}

export function openScreenContextMenu({ anchor, on, locked, company, onSet } = {}) {
  closeScreenContextMenu();
  if (!anchor || typeof document === 'undefined') return () => {};
  _style();
  const t = menuText({ on: !!on, locked: !!locked, company });

  const box = document.createElement('div');
  box.className = 'qm-scm';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', 'Screen context');
  const title = document.createElement('div');
  title.className = 'qm-scm__title';
  title.textContent = t.title;
  const body = document.createElement('div');
  body.className = 'qm-scm__body';
  body.textContent = t.body;
  box.append(title, body);

  let btn = null;
  if (t.action) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'qm-scm__btn' + (on ? ' qm-scm__btn--quiet' : '');
    btn.textContent = t.action;
    btn.addEventListener('click', () => {
      close();
      try { if (typeof onSet === 'function') onSet(!on); } catch {}
    });
    box.appendChild(btn);
  } else {
    const lock = document.createElement('div');
    lock.className = 'qm-scm__lock';
    lock.innerHTML = LOCK_SVG;
    lock.append(document.createTextNode(t.lock));
    box.appendChild(lock);
  }

  document.body.appendChild(box);

  // Above the chip when there is room (the composer and the strip both sit
  // low in their windows), else below; never past the window's edges.
  const r = anchor.getBoundingClientRect();
  const w = box.offsetWidth;
  const h = box.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const left = Math.max(8, Math.min(r.left, vw - w - 8));
  const above = r.top - h - 8;
  const top = above >= 8 ? above : Math.min(r.bottom + 8, Math.max(8, vh - h - 8));
  box.style.left = `${Math.round(left)}px`;
  box.style.top = `${Math.round(top)}px`;

  const onDown = (e) => { if (!box.contains(e.target) && !anchor.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const onBlur = () => close();
  function close() {
    if (_open !== close) return;
    _open = null;
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', onBlur);
    box.remove();
  }
  _open = close;
  // Next tick, so the click that opened it is not the one that closes it.
  setTimeout(() => {
    if (_open !== close) return;
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onBlur);
  }, 0);
  if (btn) { try { btn.focus({ preventScroll: true }); } catch {} }
  return close;
}
