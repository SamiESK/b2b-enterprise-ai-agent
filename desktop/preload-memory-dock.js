const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dockAPI', {
  onInit:    (cb) => ipcRenderer.on('mdock:init', (_e, s) => cb(s || {})),
  onClosing: (cb) => ipcRenderer.on('mdock:closing', () => cb()),
  search:  (q) => ipcRenderer.send('mdock:search', q),
  setView: (v) => ipcRenderer.send('mdock:view', v),
});
