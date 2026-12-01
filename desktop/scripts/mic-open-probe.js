// mic-open-probe — how long the pill's mic takes to open after a press, when
// Electron's main thread is busy right after it (lib/micFirst.js, ADR 0035).
//
// A renderer's getUserMedia waits on main. QuickMind's main used to start its
// post-press work (a synchronous Accessibility read of the text before the
// caret, the media pause, the screen read) the moment the start went out, and
// the mic opened that much later. This runs both orders in a real Electron,
// with main blocked for --busy ms the way that read blocks it:
//   before   the start goes out, then main is busy (the old order)
//   after    main's work waits for the pill's "mic open" (lib/micFirst.js)
//
//   npx electron scripts/mic-open-probe.js                 the real mic (macOS/Windows)
//   npx electron scripts/mic-open-probe.js --fake          Chromium's fake capture device
//   DISPLAY=:99 npx electron --no-sandbox scripts/mic-open-probe.js --fake   (Linux, under Xvfb)
//   --busy 600   how long main is blocked (default 600)   --runs 4
//
// Measured on Linux with the fake device, main blocked 600 ms: before 604–606 ms,
// after 4–6 ms (ADR 0035).
'use strict';
const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { createMicFirst } = require('../lib/micFirst');

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : dflt; };
const FAKE = process.argv.includes('--fake');
const BUSY = Number(arg('--busy', 600));
const RUNS = Number(arg('--runs', 4));
if (FAKE) app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('disable-gpu');

const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end) { /* a synchronous FFI call */ } };

app.whenReady().then(async () => {
  // QuickMind's own grant (main.js), so the request takes the same path.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');

  const page = path.join(os.tmpdir(), `qm-mic-open-probe-${process.pid}.html`);
  fs.writeFileSync(page, '<!doctype html><meta charset="utf-8"><title>mic</title>');
  const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false } });
  await win.loadFile(page);
  // The pill's order: the mic first, then word to main the moment it is open.
  await win.webContents.executeJavaScript(`
    const { ipcRenderer } = require('electron');
    ipcRenderer.on('start', async () => {
      const t0 = performance.now();
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        const ms = Math.round(performance.now() - t0);
        ipcRenderer.send('pill-mic-live', true);
        s.getTracks().forEach((t) => t.stop());
        ipcRenderer.send('opened', { ms, label: s.getAudioTracks()[0] ? '' : '' });
      } catch (e) {
        ipcRenderer.send('pill-mic-live', false);
        ipcRenderer.send('opened', { error: e.name + ': ' + e.message });
      }
    });
    true;`);

  const micFirst = createMicFirst();
  ipcMain.on('pill-mic-live', (_e, ok) => micFirst.opened(ok !== false));
  const press = (order) => new Promise((resolve) => {
    ipcMain.once('opened', (_e, r) => resolve(r));
    if (order === 'after') micFirst.press();
    win.webContents.send('start');
    if (order === 'before') setImmediate(() => busy(BUSY));
    else micFirst.after(() => busy(BUSY));
  });

  console.log(`mic-open-probe: ${FAKE ? 'fake capture device' : 'the real microphone'}, main busy ${BUSY} ms after each press`);
  await press('after');   // the first open pays the audio service's start-up
  for (let i = 0; i < RUNS; i++) {
    for (const order of ['before', 'after']) {
      const r = await press(order);
      console.log(r.error ? `  ${order.padEnd(6)}  failed: ${r.error}` : `  ${order.padEnd(6)}  mic open ${String(r.ms).padStart(4)} ms after the press`);
      await new Promise((res) => setTimeout(res, 400));
    }
  }
  try { fs.unlinkSync(page); } catch { /* temp file */ }
  app.quit();
});
