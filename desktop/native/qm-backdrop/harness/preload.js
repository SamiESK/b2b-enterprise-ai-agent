'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('harness', {
  cmd: (name, which, arg) => ipcRenderer.invoke('cmd', { name, which, arg }),
  onLog: (fn) => ipcRenderer.on('log', (_e, entry) => fn(entry)),
});
