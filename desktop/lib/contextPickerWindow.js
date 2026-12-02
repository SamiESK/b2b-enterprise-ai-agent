'use strict';


const path = require('path');

const PICKER_W = 300;
const DEFAULT_H = 380;

function options({ platform = process.platform, material = {} } = {}) {
  return {
    width: PICKER_W,
    height: DEFAULT_H,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    show: false,
    hasShadow: platform === 'darwin',
    roundedCorners: true,
    ...(platform === 'darwin' ? { type: 'panel', ...(material || {}) } : {}),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload-context-picker.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  };
}

module.exports = { options, PICKER_W, DEFAULT_H };
