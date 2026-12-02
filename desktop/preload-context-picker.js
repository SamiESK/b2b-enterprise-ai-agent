const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ctxAPI', {
  getAllRunningApps:  () => ipcRenderer.invoke('app-context:get-all-apps'),
  getDisplays:        () => ipcRenderer.invoke('app-context:get-displays'),
  getRecentApps:      () => ipcRenderer.invoke('app-context:get-recent-apps'),
  getOpenApps:        () => ipcRenderer.invoke('app-context:get-open-apps'),
  getBrowserTabs:     (appName, hwnd, exePath) => ipcRenderer.invoke('app-context:get-browser-tabs', { appName, hwnd, exePath }),
  getFavicon:         (pageUrl) => ipcRenderer.invoke('app-context:get-favicon', pageUrl),
  browserTabsAccess:  (appName) => ipcRenderer.invoke('app-context:browser-tabs-access', appName),
  allowBrowserTabs:   (appName) => ipcRenderer.invoke('app-context:allow-browser-tabs', appName),
  meetingGetList:     () => ipcRenderer.invoke('meeting:get-list'),
  companyPolicyGet:     () => ipcRenderer.invoke('company-policy:get'),
  companyPolicySetMine: (key, on) => ipcRenderer.invoke('company-policy:set-mine', key, on),
  onCompanyPolicyChanged: (cb) => ipcRenderer.on('company-policy:changed', (_e, snap) => cb(snap)),
  openFilePicker:     () => ipcRenderer.invoke('open-file-picker'),

  onAllAppsChanged:        (cb) => ipcRenderer.on('strip-all-apps-changed', (_e, data) => cb(data)),
  onAppIcon:               (cb) => ipcRenderer.on('ctx:app-icon', (_e, data) => cb(data)),

  onInit: (cb) => ipcRenderer.on('ctx:init', (_e, payload) => cb(payload)),
  onClosing: (cb) => ipcRenderer.on('ctx:closing', () => cb()),
  reportSelection: (payload) => ipcRenderer.send('ctx:select', payload),
  pickFile: () => ipcRenderer.invoke('ctx:pick-file'),
  setHeight: (h) => ipcRenderer.send('ctx:set-height', h),
  dismiss: () => ipcRenderer.send('ctx:dismiss'),
  pointerInside: (v) => ipcRenderer.send('ctx:pointer-inside', !!v),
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
