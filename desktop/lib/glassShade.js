'use strict';
// ── THE GLASS SHADE, ONE FUNCTION (macOS) ───────────────────────────────────
// The Glass tint slider's position `t` → the colour laid over the glass, for
// the main window, the strip, the silent pill and the popups alike. One
// function so the surfaces cannot drift: "whatever tint level the main app
// has… they need to be identical."
//
// The range is 0..1:
//   t = 0           no shade, the bare material ("just keep the 0 be a liquid
//                   glass"). A white frost below 0 was tried and removed; a
//                   stored negative value clamps here, to bare glass;
//   t in (0, 1]     the dark shade. Under Liquid Glass it follows the old 0.55
//                   slope up to the default position (0.6 → 0.33, so nobody's
//                   current look moves) and then climbs to 0.92, near-solid,
//                   where it used to stop at 0.55.
//
// src/shared/glassShade.js is the renderer's copy (this file is main-process
// CommonJS, and src/ is not packaged); glass-shade.test.js sweeps every slider
// position and holds the two equal.
const DARK = Object.freeze({ r: 18, g: 18, b: 18 });
const T_MIN = 0;
const LIQUID_KNEE_T = 0.6;
const LIQUID_KNEE_A = 0.33;
const LIQUID_MAX_A = 0.92;

const round3 = (n) => Math.round(n * 1000) / 1000;

/** The slider position, clamped to the range; null when not a number. */
function clampT(t) {
  const n = Number(t);
  if (t === null || t === undefined || t === '' || !Number.isFinite(n)) return null;
  return Math.max(T_MIN, Math.min(1, n));
}

/** {r,g,b,a, darkA}. darkA equals a (the dark shade's alpha); the fullscreen
 *  rule and the reading plate derive from it under that name. */
function shade(t, { liquid = false } = {}) {
  const x = clampT(t);
  if (x === null) return null;
  let a = x;
  if (liquid) {
    a = x <= LIQUID_KNEE_T
      ? x * (LIQUID_KNEE_A / LIQUID_KNEE_T)
      : LIQUID_KNEE_A + ((x - LIQUID_KNEE_T) / (1 - LIQUID_KNEE_T)) * (LIQUID_MAX_A - LIQUID_KNEE_A);
  }
  a = round3(a);
  return { ...DARK, a, darkA: a };
}

function css(t, opts) {
  const s = shade(t, opts);
  return s ? `rgba(${s.r},${s.g},${s.b},${s.a})` : null;
}

// ── THE READING PLATE (Liquid Glass only) ──────────────────────────────────
// Over a busy window behind (a chat app, a web page), the default 33% shade
// let bright shapes show straight through the text you read. So the READING
// area (the main window's content pane, the strip's answer area) carries one
// more layer, while the sidebar, edges and the strip's header stay full glass:
// glass for the frame, a calm surface where you read.
// At slider 60 the reading area totals READ_TOTAL_AT_KNEE (the shade the
// slider itself gives at 80); at 50, about 54%; at the default, 0, nothing. It scales with the
// slider below 60, to nothing at 0, so dragging toward glass still works; above
// 60 the plate holds and the base shade does the rest.
// css/overlay/02-layout.css writes the same curve in CSS from --bg-alpha;
// glass-shade.test.js holds the two equal.
const READ_TOTAL_AT_KNEE = 0.62;
const READ_PLATE_MAX = round3(1 - (1 - READ_TOTAL_AT_KNEE) / (1 - LIQUID_KNEE_A));
const READ_PLATE_SLOPE = Math.round((READ_PLATE_MAX / LIQUID_KNEE_A) * 10000) / 10000;

/** The plate's own alpha over the reading area at slider `t`; 0 off Liquid Glass. */
function readPlate(t, { liquid = false } = {}) {
  if (!liquid) return 0;
  const s = shade(t, { liquid: true });
  if (!s) return 0;
  return round3(Math.min(READ_PLATE_MAX, s.darkA * READ_PLATE_SLOPE));
}

function readPlateCss(t, opts) {
  const a = readPlate(t, opts);
  return a > 0 ? `rgba(${DARK.r},${DARK.g},${DARK.b},${a})` : 'transparent';
}

module.exports = {
  T_MIN, LIQUID_KNEE_T, LIQUID_KNEE_A, LIQUID_MAX_A, clampT, shade, css,
  READ_TOTAL_AT_KNEE, READ_PLATE_MAX, READ_PLATE_SLOPE, readPlate, readPlateCss,
};
