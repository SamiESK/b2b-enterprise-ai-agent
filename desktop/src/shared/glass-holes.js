
export const PANEL_SEL = '.sn-modal, .dv-modal, .qd-modal, .qd-preset, .qm-dlg, .rl-modal, .qm-res';
export const SCRIM_SEL = '.sn-modal-overlay, .dv-modal-overlay, .qd-modal-backdrop, .qd-preset-backdrop, .qm-dlg-backdrop, .rl-modal-backdrop, .qm-res-overlay';
export const TOAST_SEL = '.error-toast, .success-toast';

export const HOLE_INSET = 1;

const r2 = (v) => Math.round(v * 100) / 100;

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

export function holeFor(rect, origin, radius = 0, inset = HOLE_INSET) {
  const w = rect.width - 2 * inset;
  const h = rect.height - 2 * inset;
  if (!(w > 0 && h > 0)) return null;
  return { x: rect.left - origin.left + inset, y: rect.top - origin.top + inset, w, h, r: Math.max(0, radius - inset) };
}

const inside = (a, b) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
const meets = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

export function outermost(holes) {
  return holes.filter((h, i) => !holes.some((o, j) => j !== i && inside(h, o) && (!inside(o, h) || j < i)));
}

export function clipWithHoles(keep, holes) {
  const cut = outermost(holes.filter((h) => meets(h, keep)));
  if (!cut.length) return '';
  return `path(evenodd, "${roundedRectPath({ ...keep, r: 0 })}${cut.map(roundedRectPath).join('')}")`;
}

export function startGlassHoles({
  doc = document, win = window, hosts = '.app', panels = PANEL_SEL, scrims = SCRIM_SEL,
} = {}) {
  if (!doc.querySelector(hosts) || typeof ResizeObserver !== 'function' || typeof MutationObserver !== 'function') return null;
  const watch = scrims ? `${panels}, ${scrims}` : panels;

  const lastClip = new WeakMap();
  const touched = new Set();
  const observed = new Set();
  const setClip = (el, value) => {
    if ((lastClip.get(el) || '') === value) return;
    lastClip.set(el, value);
    if (value) { el.style.clipPath = value; touched.add(el); } else { el.style.removeProperty('clip-path'); touched.delete(el); }
  };

  const visible = (el) => el.isConnected && el.getClientRects().length > 0
    && win.getComputedStyle(el).visibility !== 'hidden';
  const zOf = (el) => {
    const scrim = scrims ? el.closest(scrims) : null;
    const z = scrim ? parseInt(win.getComputedStyle(scrim).zIndex, 10) : 0;
    return Number.isFinite(z) ? z : 0;
  };
  const paintOrder = (a, b) => (zOf(a) - zOf(b))
    || ((a.compareDocumentPosition(b) & 4) ? -1 : 1);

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
    for (const host of hostEls) {
      if (!host.getClientRects().length) { setClip(host, ''); continue; }
      const box = host.getBoundingClientRect();
      const clip = clipWithHoles({ x: 0, y: 0, w: box.width, h: box.height },
        open.map((o) => holeFor(o.rect, box, o.radius)).filter(Boolean));
      setClip(host, clip);
      if (clip) keep.add(host);
    }
    open.forEach((o, i) => {
      const above = open.slice(i + 1).map((a) => holeFor(a.rect, o.rect, a.radius)).filter(Boolean);
      const clip = clipWithHoles({ x: -o.rect.left, y: -o.rect.top, w: win.innerWidth, h: win.innerHeight }, above);
      setClip(o.p, clip);
      if (clip) keep.add(o.p);
    });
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
