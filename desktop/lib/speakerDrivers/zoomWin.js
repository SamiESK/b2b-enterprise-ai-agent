'use strict';


const nativeWin = require('./nativeWin');
const { TARGETS } = require('./targets');

const TARGET = TARGETS.zoom_win;

const ZOOM_EXE = TARGET.exe;

function findZoomWindow(cfg = {}, windows) {
  return nativeWin.findTargetWindow(TARGET, cfg, windows);
}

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
