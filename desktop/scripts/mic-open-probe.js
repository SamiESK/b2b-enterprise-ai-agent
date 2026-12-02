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

const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end) { } };

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');

  const page = path.join(os.tmpdir(), `qm-mic-open-probe-${process.pid}.html`);
  fs.writeFileSync(page, '<!doctype html><meta charset="utf-8"><title>mic</title>');
  const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false } });
  await win.loadFile(page);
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
  await press('after');
  for (let i = 0; i < RUNS; i++) {
    for (const order of ['before', 'after']) {
      const r = await press(order);
      console.log(r.error ? `  ${order.padEnd(6)}  failed: ${r.error}` : `  ${order.padEnd(6)}  mic open ${String(r.ms).padStart(4)} ms after the press`);
      await new Promise((res) => setTimeout(res, 400));
    }
  }
  try { fs.unlinkSync(page); } catch { }
  app.quit();
});
