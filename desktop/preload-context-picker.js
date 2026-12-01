// Preload for the native acrylic context-picker window.
// Exposes the same data IPC the in-strip picker used (so the renderer can fetch
// apps/tabs/meetings directly from the main process) plus a small contract for
// receiving the initial selection, reporting changes back, sizing, and dismissing.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ctxAPI', {
  // ── Data sources (identical channels to the old strip picker) ──────────────
  getAllRunningApps:  () => ipcRenderer.invoke('app-context:get-all-apps'),
  getDisplays:        () => ipcRenderer.invoke('app-context:get-displays'),
  getRecentApps:      () => ipcRenderer.invoke('app-context:get-recent-apps'),
  getOpenApps:        () => ipcRenderer.invoke('app-context:get-open-apps'),
  getBrowserTabs:     (appName, hwnd, exePath) => ipcRenderer.invoke('app-context:get-browser-tabs', { appName, hwnd, exePath }),
  // A tab's favicon when the tab lookup came back without one (data URL or null).
  getFavicon:         (pageUrl) => ipcRenderer.invoke('app-context:get-favicon', pageUrl),
  browserTabsAccess:  (appName) => ipcRenderer.invoke('app-context:browser-tabs-access', appName),
  allowBrowserTabs:   (appName) => ipcRenderer.invoke('app-context:allow-browser-tabs', appName),
  meetingGetList:     () => ipcRenderer.invoke('meeting:get-list'),
  // A company's app (lib/companyPolicy.js): whether running apps are listed,
  // and whether an admin locked that. { active: false } in QuickMind's own app.
  companyPolicyGet:     () => ipcRenderer.invoke('company-policy:get'),
  companyPolicySetMine: (key, on) => ipcRenderer.invoke('company-policy:set-mine', key, on),
  onCompanyPolicyChanged: (cb) => ipcRenderer.on('company-policy:changed', (_e, snap) => cb(snap)),
  openFilePicker:     () => ipcRenderer.invoke('open-file-picker'),

  // Real-time updates from the background watchers
  onAllAppsChanged:        (cb) => ipcRenderer.on('strip-all-apps-changed', (_e, data) => cb(data)),
  // An open app's icon that was not ready when its row went out (ipc/strip.js
  // _fillOpenAppIcons). { iconPath, iconDataUrl } — null takes a bad one back.
  onAppIcon:               (cb) => ipcRenderer.on('ctx:app-icon', (_e, data) => cb(data)),

  // ── Window contract ────────────────────────────────────────────────────────
  // Receive the initial selection + flags from main when the window opens.
  onInit: (cb) => ipcRenderer.on('ctx:init', (_e, payload) => cb(payload)),
  // Main asks the window to play its close animation before it's destroyed.
  onClosing: (cb) => ipcRenderer.on('ctx:closing', () => cb()),
  // Report the full current selection (apps + meetings + file) back to main → strip.
  reportSelection: (payload) => ipcRenderer.send('ctx:select', payload),
  // Trigger a file pick that attaches to the strip (handled main-side).
  pickFile: () => ipcRenderer.invoke('ctx:pick-file'),
  // Ask the window to size itself to its content (px height).
  setHeight: (h) => ipcRenderer.send('ctx:set-height', h),
  // Close the picker.
  dismiss: () => ipcRenderer.send('ctx:dismiss'),
  // Report whether the pointer is currently over the picker window (DPI-proof
  // signal for the main-process outside-click detector).
  pointerInside: (v) => ipcRenderer.send('ctx:pointer-inside', !!v),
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
