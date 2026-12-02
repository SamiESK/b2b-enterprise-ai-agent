const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('notifAPI', {
  onRender:   (cb) => ipcRenderer.on('notifw:render', (_e, payload) => cb(payload)),
  onProgress: (cb) => ipcRenderer.on('notifw:progress', (_e, data) => cb(data)),
  action:     (payload) => ipcRenderer.send('notifw:action', payload),
  setHeight:  (h) => ipcRenderer.send('notifw:set-height', h),
  dismiss:    () => ipcRenderer.send('notifw:dismiss'),
});

/* global document */
ipcRenderer.on('glass:tint-css', (_e, payload) => {
  const vars = payload && payload.vars;
  if (!vars) return;
  const apply = () => {
    try {
      for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(k, String(v));
    } catch {}
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
  else apply();
});
