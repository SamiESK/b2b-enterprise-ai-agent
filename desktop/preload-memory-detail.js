// Preload for the native acrylic Memory detail-panel window.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('detailAPI', {
  // main → window: render { html, tint }
  onRender:  (cb) => ipcRenderer.on('mdetail:render', (_e, p) => cb(p || {})),
  onClosing: (cb) => ipcRenderer.on('mdetail:closing', () => cb()),
  // window → main → overlay
  close:  ()   => ipcRenderer.send('mdetail:close'),
  forget: ()   => ipcRenderer.send('mdetail:forget'),
  open:   (id) => ipcRenderer.send('mdetail:open', id),
  hoverRelated: (id) => ipcRenderer.send('mdetail:hover', id),
});
