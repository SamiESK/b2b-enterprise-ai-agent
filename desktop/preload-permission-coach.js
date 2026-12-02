'use strict';


const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('permCoach', {
  onState: (cb) => ipcRenderer.on('perm-coach-state', (_e, state) => cb(state)),
  startDrag: () => ipcRenderer.send('perm-coach-drag'),
  close: () => ipcRenderer.send('perm-coach-close'),
  restart: () => ipcRenderer.send('perm-coach-restart'),
});
