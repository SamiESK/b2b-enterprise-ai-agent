// Preload for the native acrylic Memory dock window.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dockAPI', {
  // main → window: initial state { view: 'field'|'index', query }
  onInit:    (cb) => ipcRenderer.on('mdock:init', (_e, s) => cb(s || {})),
  // main → window: about to close (play fade-out)
  onClosing: (cb) => ipcRenderer.on('mdock:closing', () => cb()),
  // window → main → overlay
  search:  (q) => ipcRenderer.send('mdock:search', q),
  setView: (v) => ipcRenderer.send('mdock:view', v),
});
