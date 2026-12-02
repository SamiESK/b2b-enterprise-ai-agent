'use strict';


const RUNGS = Object.freeze({
  bar:        { w: 52,  h: 11 },
  pill:       { w: 132, h: 46 },
  dictation:  { w: 132, h: 46 },
  command:    { w: 132, h: 46 },
  processing: { w: 132, h: 46 },
  busy:       { w: 132, h: 46 },
  notify:     { w: 150, h: 46 },
  error:      { w: 132, h: 46 },
});

const MEASURED_RUNGS = Object.freeze(['busy', 'notify']);
const isMeasuredRung = (rung) => MEASURED_RUNGS.indexOf(rung) >= 0;

const measuresHeight = (rung) => rung === 'notify';

const COLLAPSED_PAD = 8;

const ANCHOR_H = Object.freeze({ left: 0, center: 0.5, right: 1 });
const ANCHOR_V = Object.freeze({ top: 0, middle: 0.5, bottom: 1 });
const DEFAULT_ANCHOR = Object.freeze({ h: 'center', v: 'bottom' });

function anchorFrac(anchor) {
  const a = anchor && typeof anchor === 'object' ? anchor : DEFAULT_ANCHOR;
  const fx = ANCHOR_H[a.h] !== undefined ? ANCHOR_H[a.h] : ANCHOR_H[DEFAULT_ANCHOR.h];
  const fy = ANCHOR_V[a.v] !== undefined ? ANCHOR_V[a.v] : ANCHOR_V[DEFAULT_ANCHOR.v];
  return { fx, fy };
}

function anchorPoint(rect, anchor) {
  const r = readRect(rect);
  const { fx, fy } = anchorFrac(anchor);
  return { x: r.x + fx * r.w, y: r.y + fy * r.h };
}

function anchorOrientation(anchor) {
  const a = anchor && typeof anchor === 'object' ? anchor : DEFAULT_ANCHOR;
  return (a.v === 'middle' && (a.h === 'left' || a.h === 'right')) ? 'vertical' : 'horizontal';
}

const VERTICAL_RUNGS = Object.freeze(['bar']);

const RUNG_RADIUS = Object.freeze({
  bar: 999, pill: 999, dictation: 999, command: 999, processing: 999, busy: 999,
  notify: 999,
  panel: 24,
});


const num = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback);
const atLeast0 = (v) => (v > 0 ? v : 0);

function readRect(r) {
  const o = r && typeof r === 'object' ? r : {};
  return {
    x: num(o.x),
    y: num(o.y),
    w: num(o.w !== undefined ? o.w : o.width),
    h: num(o.h !== undefined ? o.h : o.height),
  };
}


function toWindowSpace(screenRect, winBounds) {
  const r = readRect(screenRect);
  const b = readRect(winBounds);
  return {
    x: atLeast0(r.x - b.x),
    y: atLeast0(r.y - b.y),
    w: atLeast0(r.w),
    h: atLeast0(r.h),
  };
}

function shapeForRung(rung, pillRect, opts) {
  const p = readRect(pillRect);
  const o = opts && typeof opts === 'object' ? opts : {};
  const base = RUNGS[rung] || RUNGS.bar;

  const pad = Number.isFinite(o.pad) ? o.pad : COLLAPSED_PAD;
  const rot = anchorOrientation(o.anchor) === 'vertical' && VERTICAL_RUNGS.indexOf(rung) >= 0;
  const baseW = rot ? base.h : base.w;
  const baseH = rot ? base.w : base.h;
  const wantW = Number.isFinite(o.w) && o.w > 0 ? o.w : baseW;
  const wantH = Number.isFinite(o.h) && o.h > 0 ? o.h : baseH;

  const w = Math.min(Math.round(wantW), Math.round(p.w));
  const h = Math.min(Math.round(wantH), Math.round(p.h));
  const { fx, fy } = anchorFrac(o.anchor);
  const place = (span, size, f) => (
    f === 0 ? pad : f === 1 ? span - pad - size : (span - size) / 2
  );
  return {
    x: Math.round(p.x + place(p.w, w, fx)),
    y: Math.round(p.y + place(p.h, h, fy)),
    w: atLeast0(w),
    h: atLeast0(h),
  };
}

function radiusFor(rung, w, h) {
  const want = Number.isFinite(rung)
    ? rung
    : (RUNG_RADIUS[rung] !== undefined ? RUNG_RADIUS[rung] : RUNG_RADIUS.pill);
  const ceiling = Math.min(num(w), num(h)) / 2;
  return atLeast0(Math.min(num(want), ceiling));
}

function inflate(rect, px) {
  const r = readRect(rect);
  const d = num(px);
  return {
    x: r.x - d,
    y: r.y - d,
    w: atLeast0(r.w + 2 * d),
    h: atLeast0(r.h + 2 * d),
  };
}


const GLASS_LEAD = 1;

const MERCURY_EASING = Object.freeze([0.30, 0.88, 0.28, 1]);

const MERCURY = Object.freeze({
  ms: 520,
  easing: MERCURY_EASING,
  cssEasing: `cubic-bezier(${MERCURY_EASING.join(', ')})`,
  resumeMs: 340,
});

const MERCURY_STEPS = Object.freeze([
  Object.freeze({ at: 0.00, wOf: 'from', wk: 1.00, hOf: 'from', hk: 1.00, radius: 'from' }),
  Object.freeze({ at: 0.80, wOf: 'to', wk: 1.00, hOf: 'to', hk: 1.00, radius: 'to' }),
  Object.freeze({ at: 1.00, wOf: 'to', wk: 1.00, hOf: 'to', hk: 1.00, radius: 'to' }),
]);

const SWELL_STEPS = Object.freeze([
  Object.freeze({ at: 0.00, wOf: 'from', wk: 1.00, hOf: 'from', hk: 1.00, radius: 'from' }),
  Object.freeze({ at: 0.22, wOf: 'from', wk: 0.82, hOf: 'from', hk: 1.50, radius: 'stadium', approach: true }),
  Object.freeze({ at: 0.72, wOf: 'to',   wk: 1.03, hOf: 'to',   hk: 1.04, radius: 'to+5' }),
  Object.freeze({ at: 1.00, wOf: 'to',   wk: 1.00, hOf: 'to',   hk: 1.00, radius: 'to' }),
]);

const GLIDE_STEPS = Object.freeze([
  Object.freeze({ at: 0.00, wOf: 'from', wk: 1.00, hOf: 'from', hk: 1.00, radius: 'from' }),
  Object.freeze({ at: 0.70, wOf: 'to',   wk: 1.00, hOf: 'to',   hk: 1.00, radius: 'to' }),
  Object.freeze({ at: 1.00, wOf: 'to',   wk: 1.00, hOf: 'to',   hk: 1.00, radius: 'to' }),
]);

const DEFAULT_CHARACTER = 'mercury';
const CHARACTERS = Object.freeze({
  glide:   Object.freeze({ steps: GLIDE_STEPS,   ms: 360, easing: Object.freeze([0.22, 1, 0.36, 1]), resumeMs: 240 }),
  mercury: Object.freeze({ steps: MERCURY_STEPS, ms: 520, easing: MERCURY_EASING, collapseEasing: MERCURY_EASING, resumeMs: 340 }),
  swell:   Object.freeze({ steps: SWELL_STEPS,   ms: 500, easing: Object.freeze([0.28, 0.96, 0.26, 1]), resumeMs: 320 }),
});
const CHARACTER_NAMES = Object.freeze(Object.keys(CHARACTERS));
const characterFor = (name) => CHARACTERS[name] || CHARACTERS[DEFAULT_CHARACTER];

const _r2 = (v) => Math.round(num(v) * 100) / 100;
const _r4 = (v) => Math.round(num(v) * 10000) / 10000;
const _clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));

const EASING_POINTS = Object.freeze({
  linear:        Object.freeze([0, 0, 1, 1]),
  ease:          Object.freeze([0.25, 0.1, 0.25, 1]),
  'ease-in':     Object.freeze([0.42, 0, 1, 1]),
  'ease-out':    Object.freeze([0, 0, 0.58, 1]),
  'ease-in-out': Object.freeze([0.42, 0, 0.58, 1]),
});

const REVERSE_KEYWORD = Object.freeze({
  linear: 'linear', ease: 'ease',
  'ease-in': 'ease-out', 'ease-out': 'ease-in', 'ease-in-out': 'ease-in-out',
});

function reverseEasing(e) {
  if (typeof e === 'string') return REVERSE_KEYWORD[e] || e;
  if (Array.isArray(e) && e.length >= 4) {
    const m = [_r4(1 - e[2]), _r4(1 - e[3]), _r4(1 - e[0]), _r4(1 - e[1])];
    const inRange = m[1] >= 0 && m[1] <= 1 && m[3] >= 0 && m[3] <= 1;
    return inRange ? m : e.slice(0, 4).map(_r4);
  }
  return e;
}

function cssEasing(e) {
  if (typeof e === 'string') return e;
  if (Array.isArray(e) && e.length >= 4) return `cubic-bezier(${e[0]}, ${e[1]}, ${e[2]}, ${e[3]})`;
  return MERCURY.cssEasing;
}

function bezierY(points, x) {
  const p = Array.isArray(points) && points.length >= 4
    ? points
    : (EASING_POINTS[points] || MERCURY.easing);
  const [x1, y1, x2, y2] = p;
  const t = _clamp(num(x), 0, 1);
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const fx = (u) => ((ax * u + bx) * u + cx) * u;
  const dfx = (u) => (3 * ax * u + 2 * bx) * u + cx;
  let u = t;
  for (let i = 0; i < 6; i++) {
    const d = fx(u) - t;
    const g = dfx(u);
    if (Math.abs(d) < 1e-5 || Math.abs(g) < 1e-6) break;
    u -= d / g;
  }
  return ((ay * u + by) * u + cy) * u;
}

function _extent(small, big, steps) {
  const table = Array.isArray(steps) && steps.length ? steps : CHARACTERS[DEFAULT_CHARACTER].steps;
  let w = 0, h = 0;
  for (const s of table) {
    w = Math.max(w, (s.wOf === 'from' ? small.w : big.w) * s.wk);
    h = Math.max(h, (s.hOf === 'from' ? small.h : big.h) * s.hk);
  }
  return { w, h };
}

function morphStageRect(a, b, workArea, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const lead = Number.isFinite(o.lead) ? o.lead : GLASS_LEAD;
  const ra = readRect(a), rb = readRect(b);
  const aFirst = ra.w * ra.h <= rb.w * rb.h;
  const small = aFirst ? ra : rb;
  const big = aFirst ? rb : ra;
  const ext = _extent(small, big, characterFor(o.character).steps);

  const { fx, fy } = anchorFrac(o.anchor);
  const aS = { x: small.x + fx * small.w, y: small.y + fy * small.h };
  const aB = { x: big.x + fx * big.w, y: big.y + fy * big.h };
  const left = Math.min(aS.x, aB.x) - fx * ext.w;
  const right = Math.max(aS.x, aB.x) + (1 - fx) * ext.w;
  const top = Math.min(aS.y, aB.y) - fy * ext.h;
  const bot = Math.max(aS.y, aB.y) + (1 - fy) * ext.h;

  const leadL = fx === 0 ? 0 : lead, leadR = fx === 1 ? 0 : lead;
  const leadT = fy === 0 ? 0 : lead, leadB = fy === 1 ? 0 : lead;
  let x = Math.round(left - leadL);
  let width = Math.round(right - left) + leadL + leadR;
  let y = Math.round(top - leadT);
  let height = Math.ceil(bot - top) + leadT + leadB;

  const wa = workArea ? readRect(workArea) : null;
  if (wa && wa.w > 0 && wa.h > 0) {
    const waX = Math.round(wa.x), waY = Math.round(wa.y);
    const waR = waX + Math.round(wa.w), waB = waY + Math.round(wa.h);
    const L = Math.max(x, waX), R = Math.min(x + width, waR);
    const T = Math.max(y, waY), B = Math.min(y + height, waB);
    x = L; width = Math.max(1, R - L);
    y = T; height = Math.max(1, B - T);
  }

  const lift = {
    x: Math.round(aB.x - (x + fx * width)),
    y: Math.round(aB.y - (y + fy * height)),
  };
  return { x, y, width, height, lift };
}

function _mirrorFrames(fwd) {
  const n = fwd.length;
  const out = [];
  for (let j = 0; j < n; j++) {
    const src = fwd[n - 1 - j];
    const f = { at: _r4(1 - src.at), x: src.x, y: src.y, w: src.w, h: src.h, radius: src.radius, easing: null };
    if (j > 0) f.easing = reverseEasing(fwd[n - j].easing);
    out.push(f);
  }
  return out;
}

function contentRevealAt(frames, box) {
  if (!Array.isArray(frames) || frames.length < 2) return 1;
  const b = readRect(box);
  const cross = (key, target) => {
    if (!(target > 0)) return 0;
    if (frames[0][key] >= target) return frames[0].at;
    for (let i = 1; i < frames.length; i++) {
      const lo = frames[i - 1], hi = frames[i];
      if (hi[key] >= target && lo[key] < target) {
        const span = hi[key] - lo[key];
        const k = span > 0 ? (target - lo[key]) / span : 0;
        return lo.at + (hi.at - lo.at) * k;
      }
    }
    return frames[frames.length - 1].at;
  };
  return Math.max(cross('w', b.w), cross('h', b.h));
}

/**
 * Resolve Mercury for one morph.
 *
 * @param {{x,y,width|w,height|h}} from  the morph's START, SCREEN space
 * @param {{x,y,width|w,height|h}} to    the morph's END, SCREEN space
 * @param {object} opts
 *   - `stage`      the rect from `morphStageRect` (required — every returned
 *                  box is expressed relative to it)
 *   - `mode`       'expand' | 'collapse'; a collapse mirrors the timeline
 *   - `fromRadius` / `toRadius`  the endpoint corner radii, in px
 *   - `content`    the box the content is pinned at (defaults to the big end) —
 *                  what `reveal` is measured against
 *   - `skipApproach` drop the two frames that lead AWAY from the target (the
 *                  neck and the climb) — an interrupt already past them must
 *                  not pinch back down
 *   - `ms`         override the duration
 *   - `lead`       glass lead in px (default 1)
 * @returns {{ms,easing,cssEasing,stage,frames,glass,css,fade,reveal}}
 *   `frames` — the canonical list: CSS-box geometry, COMPOSITION easing.
 *   `glass`  — `frames` inflated by `lead`, for `backdrop.animateShape`.
 *   `css`    — `frames` with the easing shifted one key frame earlier, for
 *              `element.animate()`. Never re-shift it.
 */
function mercuryKeyframes(from, to, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const f = readRect(from), t = readRect(to);
  const stage = readRect(o.stage || { x: 0, y: 0, w: 0, h: 0 });
  const lead = Number.isFinite(o.lead) ? o.lead : GLASS_LEAD;
  const collapse = o.mode === 'collapse';
  const character = characterFor(o.character);
  const steps0 = character.steps;
  const defEasing = character.easing;
  const ms = Number.isFinite(o.ms) && o.ms > 0 ? o.ms : character.ms;

  const small = collapse ? t : f;
  const big = collapse ? f : t;
  const smallR = num(collapse ? o.toRadius : o.fromRadius);
  const bigR = num(collapse ? o.fromRadius : o.toRadius);

  const ref = readRect(o.neckRef || RUNGS.pill);
  const refBig = readRect(o.floodRef || big);

  const steps = o.skipApproach ? steps0.filter((s) => !s.approach) : steps0;

  const { fx: afx, fy: afy } = anchorFrac(o.anchor);
  const fromA = { x: f.x + afx * f.w, y: f.y + afy * f.h };
  const toA = { x: t.x + afx * t.w, y: t.y + afy * t.h };

  const fwd = steps.map((s, i) => {
    const sw = s.approach ? ref.w : small.w;
    const sh = s.approach ? ref.h : small.h;
    const bw = s.approach ? refBig.w : big.w;
    const bh = s.approach ? refBig.h : big.h;
    const w = atLeast0((s.wOf === 'from' ? sw : bw) * s.wk);
    const h = atLeast0((s.hOf === 'from' ? sh : bh) * s.hk);
    const p = collapse ? 1 - s.at : s.at;
    const ax = fromA.x + (toA.x - fromA.x) * p;
    const ay = fromA.y + (toA.y - fromA.y) * p;
    let r;
    const toPlus = typeof s.radius === 'string' && /^to\+\d+$/.test(s.radius);
    if (s.radius === 'from') r = smallR;
    else if (s.radius === 'to') r = bigR;
    else if (toPlus) r = bigR + Number(s.radius.slice(3));
    else if (s.radius === 'stadium') r = Math.min(w, h) / 2;
    else r = Math.min(w, h) * num(s.radius);
    return {
      at: s.at,
      x: _r2(ax - afx * w - stage.x),
      y: _r2(ay - afy * h - stage.y),
      w: _r2(w),
      h: _r2(h),
      radius: _r2(radiusFor(r, w, h)),
      easing: i === 0 ? null : (s.easing || defEasing),
    };
  });

  const frames = collapse ? _mirrorFrames(fwd) : fwd;
  if (collapse && character.collapseEasing) {
    for (let i = 1; i < frames.length; i++) frames[i].easing = character.collapseEasing;
  }

  const contentBox = o.content ? readRect(o.content) : big;
  const fwdReveal = _clamp(contentRevealAt(fwd, contentBox), 0.05, 0.95);
  const reveal = _r4(collapse ? 1 - fwdReveal : fwdReveal);

  const glass = frames.map((f2) => {
    const g = inflate({ x: f2.x, y: f2.y, w: f2.w, h: f2.h }, lead);
    const out = {
      at: f2.at, x: _r2(g.x), y: _r2(g.y), w: _r2(g.w), h: _r2(g.h),
      radius: _r2(radiusFor(f2.radius + lead, g.w, g.h)),
    };
    if (f2.easing) out.easing = f2.easing;
    return out;
  });

  const css = frames.map((f2, i) => {
    const next = frames[i + 1];
    const out = { at: f2.at, x: f2.x, y: f2.y, w: f2.w, h: f2.h, radius: f2.radius };
    if (next) out.easing = cssEasing(next.easing || defEasing);
    return out;
  });

  const fade = collapse
    ? [{ at: 0, opacity: 1, easing: 'ease-in' }, { at: reveal, opacity: 0 }, { at: 1, opacity: 0 }]
    : [{ at: 0, opacity: 0 }, { at: reveal, opacity: 0, easing: 'ease-out' }, { at: 1, opacity: 1 }];

  return {
    ms,
    easing: defEasing,
    cssEasing: `cubic-bezier(${defEasing.join(', ')})`,
    stage: { x: stage.x, y: stage.y, w: stage.w, h: stage.h },
    frames, glass, css, fade, reveal,
  };
}

function mercuryAt(frames, t) {
  if (!Array.isArray(frames) || !frames.length) return null;
  const pick = (f) => ({ x: f.x, y: f.y, w: f.w, h: f.h, radius: f.radius });
  const p = _clamp(num(t), 0, 1);
  if (p <= frames[0].at) return pick(frames[0]);
  for (let i = 1; i < frames.length; i++) {
    const lo = frames[i - 1], hi = frames[i];
    if (p > hi.at) continue;
    const span = hi.at - lo.at;
    const k = span > 0 ? (p - lo.at) / span : 1;
    const e = bezierY(hi.easing || MERCURY.easing, k);
    const mix = (a, b) => _r2(a + (b - a) * e);
    return { x: mix(lo.x, hi.x), y: mix(lo.y, hi.y), w: atLeast0(mix(lo.w, hi.w)), h: atLeast0(mix(lo.h, hi.h)), radius: atLeast0(mix(lo.radius, hi.radius)) };
  }
  return pick(frames[frames.length - 1]);
}


const _r6 = (v) => Math.round(num(v) * 1e6) / 1e6;

function easingPoints(e) {
  if (Array.isArray(e) && e.length >= 4) return e.slice(0, 4).map((v) => num(v));
  if (typeof e === 'string' && EASING_POINTS[e]) return EASING_POINTS[e].slice();
  return MERCURY.easing.slice();
}

function _bez(p, s) {
  const m = 1 - s;
  const b1 = 3 * m * m * s, b2 = 3 * m * s * s, b3 = s * s * s;
  return [b1 * p[0] + b2 * p[2] + b3, b1 * p[1] + b2 * p[3] + b3];
}

function splitEasing(easing, e) {
  const p = easingPoints(easing);
  let lo = 0, hi = 1;
  for (let i = 0; i < 64; i++) {
    const mid = (lo + hi) / 2;
    if (_bez(p, mid)[1] < e) lo = mid; else hi = mid;
  }
  const s = (lo + hi) / 2;
  const at = (a, b) => [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s];
  const P0 = [0, 0], P1 = [p[0], p[1]], P2 = [p[2], p[3]], P3 = [1, 1];
  const A = at(P0, P1), B = at(P1, P2), C = at(P2, P3);
  const D = at(A, B), E = at(B, C);
  const [u, v] = at(D, E);
  return {
    u,
    e: v,
    head: [A[0] / u, A[1] / v, D[0] / u, D[1] / v].map(_r6),
    tail: [(E[0] - u) / (1 - u), (E[1] - v) / (1 - v), (C[0] - u) / (1 - u), (C[1] - v) / (1 - v)].map(_r6),
  };
}

function cornerClipFrames(frames, R) {
  const list = Array.isArray(frames) ? frames : [];
  const D = 2 * num(R);
  const small = (f) => f.w < D || f.h < D;
  const out = list.length ? [{ ...list[0] }] : [];
  for (let i = 1; i < list.length; i++) {
    const lo = list[i - 1], hi = list[i];
    let e = null;
    if (D > 0 && small(lo) && !small(hi)) {
      e = 0;
      for (const k of ['w', 'h']) if (lo[k] < D) e = Math.max(e, (D - lo[k]) / (hi[k] - lo[k]));
    } else if (D > 0 && !small(lo) && small(hi)) {
      e = 1;
      for (const k of ['w', 'h']) if (hi[k] < D) e = Math.min(e, (lo[k] - D) / (lo[k] - hi[k]));
    }
    if (e != null && e > 1e-4 && e < 1 - 1e-4) {
      const cut = splitEasing(hi.easing || MERCURY.easing, e);
      if (cut.u > 1e-4 && cut.u < 1 - 1e-4) {
        const mix = (a, b) => _r2(a + (b - a) * cut.e);
        out.push({
          at: _r6(lo.at + (hi.at - lo.at) * cut.u),
          x: mix(lo.x, hi.x), y: mix(lo.y, hi.y), w: mix(lo.w, hi.w), h: mix(lo.h, hi.h),
          radius: mix(lo.radius, hi.radius),
          easing: cut.head,
        });
        out.push({ ...hi, easing: cut.tail });
        continue;
      }
    }
    out.push({ ...hi });
  }
  const corner = out.map((f) => {
    const w = Math.max(f.w, D), h = Math.max(f.h, D);
    const c = { at: f.at, x: _r2(f.x - (w - f.w) / 2), y: _r2(f.y - (h - f.h) / 2), w: _r2(w), h: _r2(h), radius: num(R) };
    if (f.easing) c.easing = f.easing;
    return c;
  });
  return { frames: out, corner };
}

function liveBox(sample, from, to, cap) {
  const s = readRect(sample), f = readRect(from), t = readRect(to);
  const lo = { w: Math.min(f.w, t.w), h: Math.min(f.h, t.h) };
  const hi = { w: Math.max(f.w, t.w), h: Math.max(f.h, t.h) };
  if (!(s.w > 0) || !(s.h > 0)) return null;
  if (s.w < lo.w / 2 || s.h < lo.h / 2) return null;
  if (s.w > hi.w * 2 || s.h > hi.h * 2) return null;
  const c = cap ? readRect(cap) : { w: 0, h: 0 };
  return {
    w: atLeast0(Math.min(Math.round(s.w), hi.w, c.w > 0 ? c.w : Infinity)),
    h: atLeast0(Math.min(Math.round(s.h), hi.h, c.h > 0 ? c.h : Infinity)),
  };
}

module.exports = {
  toWindowSpace,
  shapeForRung,
  radiusFor,
  inflate,
  liveBox,
  morphStageRect,
  mercuryKeyframes,
  mercuryAt,
  cornerClipFrames,
  splitEasing,
  easingPoints,
  contentRevealAt,
  bezierY,
  reverseEasing,
  cssEasing,
  RUNGS,
  RUNG_RADIUS,
  MEASURED_RUNGS,
  isMeasuredRung,
  measuresHeight,
  COLLAPSED_PAD,
  ANCHOR_H,
  ANCHOR_V,
  DEFAULT_ANCHOR,
  anchorFrac,
  anchorPoint,
  anchorOrientation,
  VERTICAL_RUNGS,
  MERCURY,
  MERCURY_STEPS,
  CHARACTERS,
  CHARACTER_NAMES,
  characterFor,
  DEFAULT_CHARACTER,
  GLASS_LEAD,
  EASING_POINTS,
};
