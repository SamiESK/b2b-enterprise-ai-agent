'use strict';


const UI_SCALE_MIN = 0.8;
const UI_SCALE_MAX = 1.6;
const UI_SCALE_AUTO = 'auto';

const LADDER = [
  { minDiag: 4100, zoom: 1.30 },
  { minDiag: 3500, zoom: 1.20 },
  { minDiag: 3000, zoom: 1.10 },
];
const ZOOM_NONE = 1;

function _clamp(n) {
  return Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, n));
}

function zoomForDisplay(display) {
  const size = display && display.size;
  const w = Number(size && size.width);
  const h = Number(size && size.height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return ZOOM_NONE;
  const diag = Math.hypot(w, h);
  for (const rung of LADDER) {
    if (diag >= rung.minDiag) return rung.zoom;
  }
  return ZOOM_NONE;
}

function resolveZoom(mode, display) {
  if (mode === undefined || mode === null || mode === '' || mode === UI_SCALE_AUTO) {
    return zoomForDisplay(display);
  }
  const n = Number(mode);
  if (!Number.isFinite(n) || n <= 0) return zoomForDisplay(display);
  return _clamp(n);
}

module.exports = {
  zoomForDisplay,
  resolveZoom,
  UI_SCALE_MIN,
  UI_SCALE_MAX,
  UI_SCALE_AUTO,
};
