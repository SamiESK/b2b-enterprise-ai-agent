'use strict';

/**
 * zoomWin.js — the Zoom-on-Windows speaker driver, as a thin wrapper.
 *
 * The walk itself lives in nativeWin.js, which serves every app whose meeting
 * UI is embedded Chromium (Zoom, Teams, Slack huddles, a browser showing
 * Meet); Zoom is one TARGET in targets.js. This module keeps the original
 * Zoom-named entry points for the wiring and tests that use them.
 */

const nativeWin = require('./nativeWin');
const { TARGETS } = require('./targets');

const TARGET = TARGETS.zoom_win;

/** Zoom's process image, matched against the exe BASENAME (see targets.js). */
const ZOOM_EXE = TARGET.exe;

/** The Zoom in-call window from a window list — see nativeWin.findTargetWindow. */
function findZoomWindow(cfg = {}, windows) {
  return nativeWin.findTargetWindow(TARGET, cfg, windows);
}

/**
 * @param {object} markers  the loaded markers tree (zoom.win is used)
 * @param {{helper?: object, findWindow?: Function, now?: Function}} [deps]
 */
function createZoomWinDriver(markers, deps = {}) {
  return nativeWin.createNativeWinDriver(TARGET, markers, deps);
}

module.exports = {
  createZoomWinDriver,
  findZoomWindow,
  speakerArgs: nativeWin.speakerArgs,
  runLines: nativeWin.runLines,
  ZOOM_EXE,
  TARGET,
};
