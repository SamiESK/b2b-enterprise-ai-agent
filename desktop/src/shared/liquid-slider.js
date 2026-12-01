// ── LIQUID GLASS SLIDERS ─────────────────────────────────────────────────────
// Every <input type="range"> in the app, drawn the way macOS 26 draws its own:
// a thin track with a white fill and a white capsule knob at rest; while you
// drag, the knob swells into a clear glass lens that magnifies the track under
// it, and springs back when you let go.
//
// THE REAL INPUT STAYS THE CONTROL. It is kept in place, invisible, on top of
// the drawing, so clicks, drags, the keyboard, focus, `input`/`change` events
// and every existing `slider.value = …` keep working untouched. The drawing
// only follows it: on its events, and on a programmatic value/min/max write,
// which fires no event (the instance's setters are wrapped for that).
//
// css/liquid-slider.css draws it; both windows import it (overlay.css,
// mini-strip.css) and call enhanceAllSliders() at startup.

const ACTIVE = 'is-active';

// ── THE LENS: real refraction of what is behind the bubble ─────────────────
// Chromium can run an SVG filter on an element's BACKDROP, so the bubble
// genuinely bends the track (and anything else) under it rather than showing a
// magnified copy. One displacement map, made once per window: the middle is
// magnified, and the bend gets much stronger toward the rim, where a real
// convex lens pulls the outside in. In bounding-box units, so the same map fits
// the bubble at every size of its spring. Where a canvas is unavailable the CSS
// falls back to the magnified copy of the track (.lq-lens).
export const LENS = Object.freeze({ w: 256, h: 170, aspect: 1.5, mag: 0.2, edge: 0, bevel: 0.38, scale: 0.6 });

const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/** RGBA displacement map for a capsule of the given aspect. Pure, for the test:
 *  R/G = 128 is "no bend"; the offset points toward the centre, so the lens
 *  samples nearer the middle (magnifies), and more so at the rim. */
export function lensMap(w = LENS.w, h = LENS.h, { aspect = LENS.aspect, mag = LENS.mag, edge = LENS.edge, bevel = LENS.bevel, scale = LENS.scale } = {}) {
  const out = new Uint8ClampedArray(w * h * 4);
  const core = (aspect - 1) / 2;                  // half-length of the capsule's straight part, in heights
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const px = ((i + 0.5) / w - 0.5) * aspect;   // in units of the height
      const py = (j + 0.5) / h - 0.5;
      const d = Math.hypot(Math.max(Math.abs(px) - core, 0), py);
      let ox = 0, oy = 0;
      if (d < 0.5) {
        const depth = (0.5 - d) / 0.5;             // 0 at the rim, 1 on the centre line
        // An even magnification across the face. `edge` adds an extra bend in
        // a BEVEL at the rim; it is 0 by default because every bevel tried
        // (spread wide: trumpets at both ends; thin: a notch; gentle: fine
        // stripes from the nearest-pixel bend) looked worse at Retina size
        // than the plain, clean magnification.
        const f = mag + edge * (1 - smooth(0, bevel, depth));
        ox = (-px * f) / aspect;                   // as a fraction of the width
        oy = -py * f;                              // as a fraction of the height
      }
      const k = (j * w + i) * 4;
      out[k] = Math.round(255 * (0.5 + ox / scale));
      out[k + 1] = Math.round(255 * (0.5 + oy / scale));
      out[k + 2] = 128;
      out[k + 3] = 255;
    }
  }
  return out;
}

let _refraction = null;
/** Put the lens filter in this window once; true when it is in. */
function ensureRefraction(doc = document) {
  if (_refraction !== null) return _refraction;
  _refraction = false;
  try {
    const c = doc.createElement('canvas');
    c.width = LENS.w; c.height = LENS.h;
    const ctx = c.getContext && c.getContext('2d');
    if (!ctx) return false;
    const img = ctx.createImageData(LENS.w, LENS.h);
    img.data.set(lensMap());
    ctx.putImageData(img, 0, 0);
    const NS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(NS, 'svg');
    svg.setAttribute('width', '0'); svg.setAttribute('height', '0'); svg.setAttribute('aria-hidden', 'true');
    svg.style.position = 'absolute';
    // sRGB: the map's numbers are offsets, not colours; a linearRGB pass would bend them.
    svg.innerHTML =
      `<filter id="lq-lens" x="0" y="0" width="1" height="1" filterUnits="objectBoundingBox" primitiveUnits="objectBoundingBox" color-interpolation-filters="sRGB">` +
      // ANTI-ALIASING, twice. The map is smoothed first, so the bend is one
      // continuous curve rather than the steps of a 192×128 image stretched
      // over the bubble. feDisplacementMap then takes the NEAREST backdrop
      // pixel, never a blend, which leaves stair-steps along every bent edge;
      // so the backdrop is softened by under half a pixel BEFORE the bend (the
      // nearest pick then lands on a smooth gradient, not a hard edge) and the
      // result by a fifth of a pixel after. Softening only the result either
      // left the steps or smeared the whole lens. (Bounding-box units: x as a
      // fraction of the width, y of the height.)
      `<feImage x="0" y="0" width="1" height="1" preserveAspectRatio="none" result="raw" href="${c.toDataURL()}"/>` +
      `<feGaussianBlur in="raw" stdDeviation="0.03 0.045" result="map"/>` +
      `<feGaussianBlur in="SourceGraphic" stdDeviation="0.009 0.0135" result="src"/>` +
      `<feDisplacementMap in="src" in2="map" scale="${LENS.scale}" xChannelSelector="R" yChannelSelector="G" result="bent"/>` +
      `<feGaussianBlur in="bent" stdDeviation="0.004 0.006"/></filter>`;
    doc.body.appendChild(svg);
    doc.documentElement.classList.add('lq-refraction');
    _refraction = true;
  } catch { _refraction = false; }
  return _refraction;
}

// ── THE STRETCH: the bubble elongates the way you drag ──────────────────────
/** Knob scale for a drag speed in px/ms. Pure, for the test. */
export function stretchFor(speed) {
  const v = Math.abs(Number(speed) || 0);
  const sx = Math.min(1.35, 1 + v * 0.5);
  return { sx, sy: 1 - (sx - 1) * 0.55 };
}
const _reduceMotion = () => {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
};

/** Where the value sits along the track, 0..1. Pure, for the test. */
export function sliderFraction(value, min, max) {
  const v = Number(value), lo = Number(min), hi = Number(max);
  if (!Number.isFinite(v) || !Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return 0;
  return Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
}

function el(cls) {
  const s = document.createElement('span');
  s.className = cls;
  s.setAttribute('aria-hidden', 'true');
  return s;
}

/** Wrap one range input. Idempotent; `data-lq="off"` opts an input out. */
export function enhanceSlider(input) {
  if (!input || input.type !== 'range' || input.dataset.lq === 'off' || input.closest('.lq-slider')) return null;

  // The wrapper takes the input's width: an inline width as written (a
  // percentage stays a percentage), otherwise the stylesheet's.
  const width = input.style.width || getComputedStyle(input).width;
  const wrap = document.createElement('span');
  wrap.className = 'lq-slider';
  if (width && width !== 'auto' && width !== '0px') wrap.style.width = width;
  // A flex child keeps flexing (strip settings: `.setting-slider { flex: 1 }`).
  const flex = getComputedStyle(input).flexGrow;
  if (flex && flex !== '0') wrap.style.flex = `${flex} 1 0`;

  const track = el('lq-track');
  track.appendChild(el('lq-fill'));
  const knob = el('lq-knob');
  const lens = el('lq-lens');
  const lensTrack = el('lq-lens-track');
  lensTrack.appendChild(el('lq-lens-fill'));
  lens.appendChild(lensTrack);
  knob.appendChild(lens);

  input.parentNode.insertBefore(wrap, input);
  wrap.append(track, knob, input);
  input.classList.add('lq-input');

  const update = () => {
    const p = sliderFraction(input.value, input.min || 0, input.max || 100);
    wrap.style.setProperty('--lq-p', String(p));
    wrap.style.setProperty('--lq-w', `${wrap.clientWidth}px`);
    wrap.classList.toggle('is-disabled', !!input.disabled);
  };

  // Programmatic writes fire no event: wrap this instance's setters.
  for (const prop of ['value', 'valueAsNumber', 'min', 'max', 'disabled']) {
    const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, prop);
    if (!d || !d.set) continue;
    Object.defineProperty(input, prop, {
      configurable: true,
      get() { return d.get.call(this); },
      set(v) { d.set.call(this, v); update(); },
    });
  }
  input.addEventListener('input', update);
  input.addEventListener('change', update);

  // Speed → stretch, eased by a small spring that settles back to round.
  let lastX = null, lastT = 0, target = 1, cur = 1, raf = 0;
  const knobX = () => sliderFraction(input.value, input.min || 0, input.max || 100) * Math.max(0, wrap.clientWidth - 24);
  const tick = () => {
    target += (1 - target) * 0.14;                 // the push fades if you hold still
    cur += (target - cur) * 0.28;
    const { sy } = stretchFor((cur - 1) / 0.5);
    wrap.style.setProperty('--lq-sx', cur.toFixed(3));
    wrap.style.setProperty('--lq-sy', sy.toFixed(3));
    if (Math.abs(cur - 1) > 0.002 || Math.abs(target - 1) > 0.002) raf = requestAnimationFrame(tick);
    else { raf = 0; wrap.style.setProperty('--lq-sx', '1'); wrap.style.setProperty('--lq-sy', '1'); }
  };
  input.addEventListener('input', () => {
    if (!wrap.classList.contains(ACTIVE) || _reduceMotion()) return;
    const now = performance.now(), x = knobX();
    if (lastX !== null && now > lastT) target = Math.max(target, stretchFor((x - lastX) / (now - lastT)).sx);
    lastX = x; lastT = now;
    if (!raf && typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(tick);
  });

  // The lens is for a pointer drag; the keyboard moves the knob without it.
  const release = () => {
    wrap.classList.remove(ACTIVE);
    lastX = null;
    window.removeEventListener('pointerup', release, true);
    window.removeEventListener('pointercancel', release, true);
  };
  input.addEventListener('pointerdown', () => {
    if (input.disabled) return;
    wrap.classList.add(ACTIVE);
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
  });
  input.addEventListener('blur', release);

  // Width changes (a window resize, a hidden page shown) move the knob's px.
  if (typeof ResizeObserver === 'function') new ResizeObserver(update).observe(wrap);
  update();
  return wrap;
}

/** Every range input under `root`. */
export function enhanceAllSliders(root = document) {
  ensureRefraction(root.ownerDocument || root);
  return [...root.querySelectorAll('input[type="range"]')].map(enhanceSlider).filter(Boolean);
}
