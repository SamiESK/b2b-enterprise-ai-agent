// Preload for the account menu's glass window (ipc/accountWindow.js).
// A thin render surface, as the bell's is (preload-notif-window.js): receives
// the menu the overlay rendered, relays clicks back, and reports its content
// height for sizing.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('acctAPI', {
  onRender:  (cb) => ipcRenderer.on('acctw:render', (_e, payload) => cb(payload)),
  action:    (payload) => ipcRenderer.send('acctw:action', payload),
  setHeight: (h) => ipcRenderer.send('acctw:set-height', h),
  dismiss:   () => ipcRenderer.send('acctw:dismiss'),
});

/* global document */
// The tint slider's shade (and on Liquid Glass the app's ground), seeded on
// load and pushed on every drag frame, the same as the bell's window.
ipcRenderer.on('glass:tint-css', (_e, payload) => {
  const vars = payload && payload.vars;
  if (!vars) return;
  const apply = () => {
    try {
      for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(k, String(v));
    } catch { /* the page is going away */ }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
  else apply();
});
