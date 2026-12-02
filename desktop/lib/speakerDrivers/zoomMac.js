'use strict';


const nativeMac = require('./nativeMac');
const { TARGETS } = require('./targets');

const TARGET = TARGETS.zoom_mac;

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
