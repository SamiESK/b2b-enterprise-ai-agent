'use strict';

/**
 * The + menu's window (the context picker), as ipc/contextPicker.js makes it.
 * One place, so scripts/context-picker-reopen-probe.js opens the very window
 * the app opens: it runs on real Windows and macOS desktops
 * (.github/workflows/context-picker-reopen-probe.yml), a company's app and
 * QuickMind's.
 */

const path = require('path');

const PICKER_W = 300;
const DEFAULT_H = 380;

/**
 * BrowserWindow options. `material` is the macOS glass or vibrancy options
 * (lib/liquidGlass.js popupMaterialOptions), ignored elsewhere.
 */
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
    focusable: false,           // never steal focus from the app being captured
    show: false,
    // macOS: a real shadow lets the OS draw a clean rounded window (and clips the
    // vibrancy to those corners). Windows uses DWM rounding + WCA instead.
    hasShadow: platform === 'darwin',
    roundedCorners: true,
    // macOS: WCA acrylic is Windows-only, so the glass is the main window's
    // material: Liquid Glass when it is on it, the vibrancy otherwise
    // (lib/liquidGlass.js popupMaterialOptions).
    // type 'panel' (NSPanel) — REQUIRED to appear over fullscreen Spaces, same
    // as the strip itself. A regular window can't join a fullscreen Space even
    // with setVisibleOnAllWorkspaces, so over a fullscreen app the picker
    // opened invisibly on another Space and the next "+" click toggle-closed
    // it — "takes 2-4 clicks to open".
    ...(platform === 'darwin' ? { type: 'panel', ...(material || {}) } : {}),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload-context-picker.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  };
}

module.exports = { options, PICKER_W, DEFAULT_H };
