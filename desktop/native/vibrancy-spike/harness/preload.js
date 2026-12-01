'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('spike', {
  run: (action, arg) => ipcRenderer.invoke('spike', action, arg),
  // Separate channel: the slider fires continuously and shouldn't spam the log.
  radius: (arg) => ipcRenderer.invoke('radius', arg),
  onResult: (cb) => ipcRenderer.on('result', (_e, d) => cb(d)),
  onEnv: (cb) => ipcRenderer.on('env', (_e, d) => cb(d)),
});
