// Preload for the native acrylic Transforms menu (Notes editor).
// A thin surface: shows the menu the overlay drew (src/overlay/notes.js
// transformsMenuHtml: the built-ins and the user's own transforms), relays the
// chosen row back to the overlay (via main), reports its content height for
// sizing, and asks to be dismissed on Esc.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('transformsAPI', {
  onRender:  (cb) => ipcRenderer.on('xformw:render', (_e, payload) => cb(payload)),
  action:    (payload) => ipcRenderer.send('xformw:action', payload),
  setHeight: (h) => ipcRenderer.send('xformw:set-height', h),
  dismiss:   () => ipcRenderer.send('xformw:dismiss'),
});

/* global document */
// The tint slider's shade — main pushes this on every drag frame and seeds it
// on load (same contract as preload-notif-window.js).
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
