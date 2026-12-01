// Harness for the animated-acrylic spike. Deliberately minimal — it exists to
// isolate ONE question from QuickMind's real window management, so a negative
// result can't be blamed on our own chrome, click-through tracking, or morph
// engine.
//
// Run:  npx electron harness/main.js       (from desktop/native/acrylic-spike)
//
// Everything is reported to stdout AND painted into the page, so a screenshot
// of the window is a complete result.

'use strict';

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');

let spike = null;
let loadError = null;
try {
  spike = require('../build/Release/acrylic_spike.node');
} catch (e) {
  loadError = e.message;
}

// STALE-BINARY GUARD. The harness JS reloads from disk on every launch; the
// compiled .node does not. Pulling a change to spike.cpp and forgetting to
// rebuild presents as "the feature silently does nothing", which is
// indistinguishable from the experiment failing — and cost a full round of
// debugging exactly that way. Name the missing exports instead.
const REQUIRED = ['attach', 'useAcrylic', 'solidRed', 'setRadius', 'animate', 'detach'];
if (spike) {
  const missing = REQUIRED.filter((fn) => typeof spike[fn] !== 'function');
  if (missing.length) {
    loadError = `STALE BINARY — missing: ${missing.join(', ')}. Run: npm run build`;
    console.error(`\n[spike] ${loadError}\n`);
  }
}

let win = null;       // the window under test — composition visual attaches here
let controls = null;  // separate, so it can never be occluded by the visual

// The test window is FIXED SIZE and never resized — that is the entire premise.
// If this approach works, the real app's window stops moving too.
const W = 900;
const H = 640;

function createWindow() {
  win = new BrowserWindow({
    width: W,
    height: H,
    x: 80,
    y: 90,
    frame: false,
    // transparent:true is the condition under test: Chromium's own (topmost)
    // composition layer must be genuinely alpha-transparent for anything we
    // put on the layer below to be visible at all.
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  win.loadFile(path.join(__dirname, 'index.html'));

  // Controls live in their OWN window. The first run put them inside the test
  // window, and the moment the visual covered the page the buttons went with
  // it — you could run the experiment exactly once and then had to restart to
  // try anything else.
  controls = new BrowserWindow({
    width: 520,
    height: 520,
    x: 80 + W + 20,
    y: 90,
    title: 'spike controls',
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  controls.loadFile(path.join(__dirname, 'controls.html'));
  controls.webContents.on('did-finish-load', () => {
    controls.webContents.send('env', {
      loadError,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      os: require('os').release(),
      W, H,
    });
  });
  controls.on('closed', () => { controls = null; app.quit(); });
}

function report(label, result) {
  console.log(`\n[spike] ${label}:`);
  console.log(JSON.stringify(result, null, 2));
  if (controls && !controls.isDestroyed()) controls.webContents.send('result', { label, result });
  return result;
}

ipcMain.handle('radius', (_e, arg) => {
  if (!spike) return report('radius', { ok: false, failedStep: 'addon not built', detail: loadError });
  let r;
  try {
    if (typeof spike.setRadius !== 'function') {
      return report('radius', { ok: false, failedStep: 'STALE BINARY — setRadius missing. Run: npm run build' });
    }
    r = spike.setRadius(arg);
  } catch (e) {
    return report('radius', { ok: false, failedStep: 'threw', detail: e.message });
  }
  // Success is quiet (the slider fires continuously and would bury everything
  // else) but FAILURE never is. Swallowing errors here is why a dead slider
  // looked identical to a working slider that wasn't rounding anything.
  if (!r || r.ok !== true) report('radius', r);
  return r;
});

ipcMain.handle('spike', (_e, action, arg) => {
  if (!spike) return report(action, { ok: false, failedStep: 'addon not built', detail: loadError });
  try {
    switch (action) {
      case 'attach-below':
        // The interesting case: the layer we believe Chromium leaves free.
        return report('attach (non-topmost)', spike.attach(win.getNativeWindowHandle(), { topmost: false }));
      case 'attach-above':
        // Expected to FAIL if Chromium really holds the topmost layer. A
        // failure here is a useful confirmation of the model, not a problem.
        return report('attach (topmost)', spike.attach(win.getNativeWindowHandle(), { topmost: true }));
      case 'acrylic-host':
        return report('acrylic (HostBackdropBrush)', spike.useAcrylic({ host: true }));
      case 'acrylic-plain':
        return report('acrylic (BackdropBrush)', spike.useAcrylic({ host: false }));
      case 'red':
        // Back to the flat colour — easier to judge z-order against than blur,
        // which can be mistaken for the desktop showing through.
        return report('solid red', spike.solidRed());
      case 'radius':
        return report(`radius ${JSON.stringify(arg)}`, spike.setRadius(arg));
      case 'expand-round':
        // ISOLATION TEST. Drives the radius through animate()'s own keyframe
        // path, which is entirely separate code from setRadius(). The clip's
        // EDGES are known to work (that's what makes expand/collapse visible),
        // so if this lands with rounded corners the radii are fine and
        // setRadius has its own bug; if it lands square, the compositor is
        // ignoring RectangleClip's corner radii on this brush and that is the
        // real finding.
        return report('expand + radius 200 (via animate)',
          spike.animate({ expand: true, radius: 200, ms: 500 }));
      case 'expand':
        return report('animate expand', spike.animate({ w: W, h: H, expand: true, ms: 500 }));
      case 'collapse':
        return report('animate collapse', spike.animate({ w: W, h: H, expand: false, ms: 500 }));
      case 'detach':
        return report('detach', { ok: spike.detach() });
      default:
        return { ok: false, failedStep: 'unknown action' };
    }
  } catch (e) {
    return report(action, { ok: false, failedStep: 'threw', detail: e.message });
  }
});

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
