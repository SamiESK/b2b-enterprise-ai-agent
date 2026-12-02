'use strict';


const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pointCoach', {
  onState: (cb) => ipcRenderer.on('point-coach-state', (_e, state) => cb(state)),
  size: (h) => ipcRenderer.send('point-coach-size', h),
  close: () => ipcRenderer.send('point-coach-close'),
});
