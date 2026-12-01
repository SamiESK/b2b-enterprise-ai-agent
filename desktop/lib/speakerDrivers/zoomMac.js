'use strict';

/**
 * zoomMac.js — the Zoom-on-macOS speaker driver, as a thin wrapper.
 *
 * The Accessibility-API walk (and its crash fuse) lives in nativeMac.js, which
 * serves every app whose meeting UI is embedded Chromium (Zoom, Teams, Slack
 * huddles); Zoom is one TARGET in targets.js. This module keeps the original
 * Zoom-named entry points for the wiring and tests that use them.
 */

const nativeMac = require('./nativeMac');
const { TARGETS } = require('./targets');

const TARGET = TARGETS.zoom_mac;

/**
 * @param {object} markers  the loaded markers tree (zoom.mac is used)
 * @param {{exec?: Function, probe?: Function, trusted?: Function, now?: Function}} [deps]
 */
function createZoomMacDriver(markers, deps = {}) {
  return nativeMac.createNativeMacDriver(TARGET, markers, deps);
}

module.exports = {
  createZoomMacDriver,
  isAvailable: nativeMac.isAvailable,
  noteLaunchOutcome: nativeMac.noteLaunchOutcome,
  TARGET,
  _internal: nativeMac._internal,
};
