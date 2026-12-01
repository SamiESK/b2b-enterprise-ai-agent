'use strict';

// Preload for permission-coach.html — the "drag QuickMind into the list" bar.
// Three calls, nothing else: render state pushed from main, hand the drag
// gesture to main (native app-bundle file drag), dismiss.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('permCoach', {
  onState: (cb) => ipcRenderer.on('perm-coach-state', (_e, state) => cb(state)),
  startDrag: () => ipcRenderer.send('perm-coach-drag'),
  close: () => ipcRenderer.send('perm-coach-close'),
  // Screen Recording / Full Disk Access are bound at process start, so the
  // running app can never see its own new grant — restarting is the only way
  // to pick it up. See COACH[kind].relaunch in lib/permissionCoach.js.
  restart: () => ipcRenderer.send('perm-coach-restart'),
});
