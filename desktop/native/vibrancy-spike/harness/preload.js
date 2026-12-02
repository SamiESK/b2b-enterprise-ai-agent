'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('spike', {
  run: (action, arg) => ipcRenderer.invoke('spike', action, arg),
  radius: (arg) => ipcRenderer.invoke('radius', arg),
  onResult: (cb) => ipcRenderer.on('result', (_e, d) => cb(d)),
  onEnv: (cb) => ipcRenderer.on('env', (_e, d) => cb(d)),
});
