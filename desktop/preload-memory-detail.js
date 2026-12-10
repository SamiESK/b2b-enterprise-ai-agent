const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('detailAPI', {
  onRender:  (cb) => ipcRenderer.on('mdetail:render', (_e, p) => cb(p || {})),
  onClosing: (cb) => ipcRenderer.on('mdetail:closing', () => cb()),
  close:  ()   => ipcRenderer.send('mdetail:close'),
  forget: ()   => ipcRenderer.send('mdetail:forget'),
  open:   (id) => ipcRenderer.send('mdetail:open', id),
  openSource: (id) => ipcRenderer.send('mdetail:open-source', id),
  hoverRelated: (id) => ipcRenderer.send('mdetail:hover', id),
});
