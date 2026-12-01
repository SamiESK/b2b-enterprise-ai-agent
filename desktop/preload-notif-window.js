// Preload for the native acrylic notification window.
// A thin render surface: receives rendered HTML from the overlay (via main),
// relays row/button clicks back, and reports its content height for sizing.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('notifAPI', {
  onRender:   (cb) => ipcRenderer.on('notifw:render', (_e, payload) => cb(payload)),
  onProgress: (cb) => ipcRenderer.on('notifw:progress', (_e, data) => cb(data)),
  action:     (payload) => ipcRenderer.send('notifw:action', payload),
  setHeight:  (h) => ipcRenderer.send('notifw:set-height', h),
  dismiss:    () => ipcRenderer.send('notifw:dismiss'),
});

/* global document */
// The tint slider's shade. Main pushes this on every drag frame and seeds it on
// load; without a listener the push landed nowhere and this window's glass was
// frozen at the hardcoded rgba in its own stylesheet while every rung of the
// strip moved with the slider.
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
