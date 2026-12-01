'use strict';

// Preload for point-coach.html — the card that points at one control in
// another app's window (lib/pointCoach.js). Three calls, nothing else: state
// pushed from main, the card's measured height back to main, dismiss.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pointCoach', {
  onState: (cb) => ipcRenderer.on('point-coach-state', (_e, state) => cb(state)),
  size: (h) => ipcRenderer.send('point-coach-size', h),
  close: () => ipcRenderer.send('point-coach-close'),
});
