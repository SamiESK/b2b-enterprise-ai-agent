/* ══ GLASS PANELS: THE WINDOW, CUT AWAY UNDER EACH OPEN PANEL ══════════════
 *
 * A panel that opens over the content (Add word, New task, the docs, the
 * confirm dialogs, the memory detail, the strip's dialogs) wears the window's
 * own material: the native glass behind the page with the window's tint on
 * it, the same shade the Glass tint slider moves. The glass is behind the
 * WHOLE page, so anything see-through over the content shows the content
 * through it. So the content is cut away under each open panel: a clip-path
 * with a rounded hole on the HOSTS, the layers that hold that content.
 *
 *   · the main window's dialogs cut .app itself, and paint the window's tint
 *     where it was (css/overlay/04-glass.css);
 *   · a panel INSIDE the content (the memory detail) cannot cut an ancestor,
 *     which would take it along, so it cuts the layers beside it (the list,
 *     the map) and paints nothing: the window's tint is already under it;
 *   · the strip's dialogs cut #strip, the strip's content, and the surface's
 *     own shade shows through (css/strip/11-dialogs.css).
 *
 * Kept in step before every paint. A MutationObserver sees a panel shown or
 * taken away (display, `hidden`, a class, added, removed) and a
 * ResizeObserver sees the hosts and each open panel change size; both run
 * before the frame is drawn, so a hole never shows without its panel, nor a
 * panel over the content. A panel over a panel (a confirm over the docs) cuts
 * the panels below it as well, or the one underneath would show through it.
 */

// The main window's dialogs, over .app, and its toasts (css/overlay/12-toast.css).
export const PANEL_SEL = '.sn-modal, .dv-modal, .qd-modal, .qd-preset, .qm-dlg, .rl-modal, .qm-res';
export const SCRIM_SEL = '.sn-modal-overlay, .dv-modal-overlay, .qd-modal-backdrop, .qd-preset-backdrop, .qm-dlg-backdrop, .rl-modal-backdrop, .qm-res-overlay';
export const TOAST_SEL = '.error-toast, .success-toast';

// The hole stops this far inside the panel's edge, so the panel's own edge
// always covers the hole's: no hairline of bare glass where two anti-aliased
// curves meet.
export const HOLE_INSET = 1;

const r2 = (v) => Math.round(v * 100) / 100;

/** SVG path data for a rounded rectangle. Pure. */
export function roundedRectPath({ x, y, w, h, r = 0 }) {
  const k = Math.max(0, Math.min(r, w / 2, h / 2));
  const L = r2(x), T = r2(y), R = r2(x + w), B = r2(y + h);
  if (!k) return `M${L} ${T}H${R}V${B}H${L}Z`;
  const K = r2(k);
  return `M${r2(x + k)} ${T}H${r2(x + w - k)}A${K} ${K} 0 0 1 ${R} ${r2(y + k)}`
    + `V${r2(y + h - k)}A${K} ${K} 0 0 1 ${r2(x + w - k)} ${B}`
    + `H${r2(x + k)}A${K} ${K} 0 0 1 ${L} ${r2(y + h - k)}`
    + `V${r2(y + k)}A${K} ${K} 0 0 1 ${r2(x + k)} ${T}Z`;
}

/** A panel's hole in `origin`'s coordinates, inset under the panel's edge; null when it has no size. Pure. */
export function holeFor(rect, origin, radius = 0, inset = HOLE_INSET) {
  const w = rect.width - 2 * inset;
  const h = rect.height - 2 * inset;
  if (!(w > 0 && h > 0)) return null;
  return { x: rect.left - origin.left + inset, y: rect.top - origin.top + inset, w, h, r: Math.max(0, radius - inset) };
}

const inside = (a, b) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
const meets = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * The holes, less any that lies inside another: the even-odd rule cuts each
 * hole by parity, so a hole inside a hole would be filled back in. Stacked
 * panels are centred, so one lies inside the other. Pure.
 */
export function outermost(holes) {
  return holes.filter((h, i) => !holes.some((o, j) => j !== i && inside(h, o) && (!inside(o, h) || j < i)));
}

/**
 * The clip-path that keeps `keep` (in the element's own coordinates) except
 * the holes that reach it; '' when none do, so the element is not clipped at
 * all. A hole wholly outside `keep` would be ADDED by the even-odd rule, so it
 * is left out. Pure.
 */
export function clipWithHoles(keep, holes) {
  const cut = outermost(holes.filter((h) => meets(h, keep)));
  if (!cut.length) return '';
  return `path(evenodd, "${roundedRectPath({ ...keep, r: 0 })}${cut.map(roundedRectPath).join('')}")`;
}

/**
 * Cut `hosts` away under every open panel of `panels`, and each panel under
 * the panels above it. Returns { update, stop }, or null where the page has
 * no host or the observers are missing.
 */
export function startGlassHoles({
  doc = document, win = window, hosts = '.app', panels = PANEL_SEL, scrims = SCRIM_SEL,
} = {}) {
  if (!doc.querySelector(hosts) || typeof ResizeObserver !== 'function' || typeof MutationObserver !== 'function') return null;
  const watch = scrims ? `${panels}, ${scrims}` : panels;

  const lastClip = new WeakMap();
  const touched = new Set();      // every element this has clipped, to undo it
  const observed = new Set();
  const setClip = (el, value) => {
    if ((lastClip.get(el) || '') === value) return;
    lastClip.set(el, value);
    if (value) { el.style.clipPath = value; touched.add(el); } else { el.style.removeProperty('clip-path'); touched.delete(el); }
  };

  const visible = (el) => el.isConnected && el.getClientRects().length > 0
    && win.getComputedStyle(el).visibility !== 'hidden';
  // Painted later = above: the higher scrim first, then document order.
  const zOf = (el) => {
    const scrim = scrims ? el.closest(scrims) : null;
    const z = scrim ? parseInt(win.getComputedStyle(scrim).zIndex, 10) : 0;
    return Number.isFinite(z) ? z : 0;
  };
  const paintOrder = (a, b) => (zOf(a) - zOf(b))
    || ((a.compareDocumentPosition(b) & 4 /* b follows a */) ? -1 : 1);

  function update() {
    const open = [...doc.querySelectorAll(panels)].filter(visible).sort(paintOrder).map((p) => ({
      p, rect: p.getBoundingClientRect(),
      radius: parseFloat(win.getComputedStyle(p).borderTopLeftRadius) || 0,
    }));
    const hostEls = [...doc.querySelectorAll(hosts)];
    const watched = [...hostEls, ...open.map((o) => o.p)];
    for (const el of watched) if (!observed.has(el)) { observed.add(el); ro.observe(el); }
    for (const el of observed) if (!watched.includes(el)) { observed.delete(el); ro.unobserve(el); }

    const keep = new Set();
    // Each host: cut under every open panel that reaches it.
    for (const host of hostEls) {
      if (!host.getClientRects().length) { setClip(host, ''); continue; }
      const box = host.getBoundingClientRect();
      const clip = clipWithHoles({ x: 0, y: 0, w: box.width, h: box.height },
        open.map((o) => holeFor(o.rect, box, o.radius)).filter(Boolean));
      setClip(host, clip);
      if (clip) keep.add(host);
    }
    // Each panel: cut under the panels above it, keeping the rest of the
    // viewport whole (a dialog's shadow is what dims the content around it).
    open.forEach((o, i) => {
      const above = open.slice(i + 1).map((a) => holeFor(a.rect, o.rect, a.radius)).filter(Boolean);
      const clip = clipWithHoles({ x: -o.rect.left, y: -o.rect.top, w: win.innerWidth, h: win.innerHeight }, above);
      setClip(o.p, clip);
      if (clip) keep.add(o.p);
    });
    // Anything cut before and not now (a panel that closed) is whole again.
    for (const el of [...touched]) if (!keep.has(el)) setClip(el, '');
  }

  const ro = new ResizeObserver(() => update());
  const touches = (node) => node.nodeType === 1 && (node.matches(watch) || !!node.querySelector(panels));
  const mo = new MutationObserver((records) => {
    for (const m of records) {
      const hit = m.type === 'attributes'
        ? m.target.nodeType === 1 && m.target.matches(watch)
        : [...m.addedNodes, ...m.removedNodes].some(touches);
      if (hit) { update(); return; }
    }
  });
  mo.observe(doc.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
  // An entrance that moves a panel ends where the panel is laid out: look again then.
  const settled = (e) => { if (e.target.nodeType === 1 && e.target.matches(panels)) update(); };
  doc.addEventListener('animationend', settled, true);
  doc.addEventListener('transitionend', settled, true);
  update();
  return {
    update,
    stop: () => {
      mo.disconnect(); ro.disconnect();
      doc.removeEventListener('animationend', settled, true);
      doc.removeEventListener('transitionend', settled, true);
      for (const el of [...touched]) setClip(el, '');
    },
  };
}
