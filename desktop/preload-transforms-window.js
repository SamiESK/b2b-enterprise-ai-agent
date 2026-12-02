const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('transformsAPI', {
  onRender:  (cb) => ipcRenderer.on('xformw:render', (_e, payload) => cb(payload)),
  action:    (payload) => ipcRenderer.send('xformw:action', payload),
  setHeight: (h) => ipcRenderer.send('xformw:set-height', h),
  dismiss:   () => ipcRenderer.send('xformw:dismiss'),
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
