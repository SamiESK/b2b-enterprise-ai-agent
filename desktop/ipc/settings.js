'use strict';

const { ipcMain, clipboard, app } = require('electron');
const { uIOhook } = require('uiohook-napi');
const state = require('../lib/appState');
const { STRIP_DEFAULTS } = require('../lib/windowManager');
const { DEFAULT_MAIN_SHORTCUT, DEFAULT_DICTATION_SHORTCUT } = require('../lib/shortcuts');
const { currentPick } = require('../lib/modelPicks');

function _stripSettingsOut(saved) {
  const out = { ...STRIP_DEFAULTS, ...(saved || {}) };
  out.preferredModel = currentPick(out.preferredModel);
  return out;
}
const _assistantAvailable = () => require('../lib/assistant/availability').assistantAvailable();

const USER_SETTINGS_DEFAULTS = {
  userName:         "",
  useCases:         [],
  alwaysOnTop:      false,
  opacity:          1.0,
  startMinimized:   false,
  shortcut:         DEFAULT_MAIN_SHORTCUT,
  dictationShortcut:DEFAULT_DICTATION_SHORTCUT,
  vadSilenceMs:     2500,
  vadMaxSeconds:    12,
  floatingBtnEnabled: true,
  theme:            "dark",
  styleSettings:    {},
  writingRules:     [],
  stripSettings:    {},
  stripChips:       ["Summarize","Explain","Rewrite professionally","Fix grammar","Make it shorter","Draft a reply"],
  preferredModel:       "auto",
  glassTint:            require('../lib/backdrop').GLASS_TINT_USER_DEFAULT_A,
  glassTintMac:         require('../lib/backdrop').MAC_OVERLAY_ALPHA_USER_DEFAULT,
  glassTintChosen:      false,
  notificationSound:    true,
  magicDotEnabled:      true,
  screenContextEnabled: true,
  runningAppsEnabled:   true,
  settingChosenAt:      {},
  stripAutoDismiss:     true,
};

const GLASS_TINT_KEY = process.platform === 'darwin' ? 'glassTintMac' : 'glassTint';

function glassTintFor(store) {
  return require('../lib/glassTintPref').effectiveTint(
    GLASS_TINT_KEY, store.get(GLASS_TINT_KEY), store.get('glassTintChosen', false) === true,
    USER_SETTINGS_DEFAULTS[GLASS_TINT_KEY]);
}

let _pushSettingsToCloud = null;

function resetUserSettings(store) {
  for (const [key, val] of Object.entries(USER_SETTINGS_DEFAULTS)) {
    store.set(key, val);
  }
  store.set("chatHistory", []);
  store.set("importedConversations", []);
  store.delete("dbUserId");
  store.delete("activeConversationId");
  store.delete("_settingsModifiedAt");
  if (Object.prototype.hasOwnProperty.call(USER_SETTINGS_DEFAULTS, 'screenContextEnabled')) {
    state.screenContextEnabled = USER_SETTINGS_DEFAULTS.screenContextEnabled !== false;
  }
  const _policy = require('../lib/companyPolicy');
  if (_policy.active()) {
    state.screenContextEnabled = _policy.isOn('screenContext');
    _policy.recheck('signed out');
  }
  store.set("assistantEnabled", false);
}

function collectUserSettings(store) {
  const out = {};
  for (const key of Object.keys(USER_SETTINGS_DEFAULTS)) {
    out[key] = store.get(key);
  }
  return out;
}

function applyUserSettings(store, settings, { windowManager, shortcuts, clipboardAndCapture }) {
  if (!settings || typeof settings !== 'object') return;

  state.settingsHydrated = true;

  const localModified = store.get('_settingsModifiedAt', 0);
  const cloudModified = settings._settingsModifiedAt || 0;
  if (localModified > cloudModified && cloudModified > 0) {
    console.log(`[SYNC] Skipping cloud settings — local is newer (local=${localModified}, cloud=${cloudModified})`);
    if (_pushSettingsToCloud) _pushSettingsToCloud('local-newer-than-cloud');
    return;
  }
  for (const [key, val] of Object.entries(settings)) {
    if (!Object.prototype.hasOwnProperty.call(USER_SETTINGS_DEFAULTS, key)) continue;
    if (val === null || val === undefined) {
      store.delete(key);
    } else {
      store.set(key, val);
    }
  }
  if (cloudModified > 0) store.set('_settingsModifiedAt', cloudModified);
  applyUserSettingsSideEffects(store, { windowManager, shortcuts, clipboardAndCapture });
}

function applyUserSettingsSideEffects(store, { windowManager, shortcuts, clipboardAndCapture }) {
  const s = collectUserSettings(store);
  if (s.theme) state.currentAppTheme = s.theme;
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    if (s.opacity !== undefined) state.mainWindow.setOpacity(Math.min(1, Math.max(0.1, s.opacity)));
    if (s.alwaysOnTop !== undefined) state.mainWindow.setAlwaysOnTop(s.alwaysOnTop);
  }
  if (s.floatingBtnEnabled === false) windowManager.setPillVisible(false, store);
  else if (s.floatingBtnEnabled === true) windowManager.setPillVisible(true, store);
  if (state.miniStripWindow && !state.miniStripWindow.isDestroyed() && s.stripSettings && typeof s.stripSettings === 'object') {
    state.miniStripWindow.webContents.send('strip-settings-updated', _stripSettingsOut(s.stripSettings));
  }
  const _tint = s[GLASS_TINT_KEY];
  if (_tint !== undefined) {
    try { windowManager.applyGlassTint(glassTintFor(store)); } catch {}
  }
  const _policy = require('../lib/companyPolicy');
  if (_policy.active()) _policy.recheck('settings pulled from the cloud');
  if (s.screenContextEnabled !== undefined || _policy.active()) {
    const _on = _policy.active() ? _policy.isOn('screenContext') : s.screenContextEnabled !== false;
    if (state.screenContextEnabled !== _on) {
      state.screenContextEnabled = _on;
      for (const w of [state.miniStripWindow, state.mainWindow]) {
        if (w && !w.isDestroyed()) { try { w.webContents.send('screen-context:changed', _on); } catch {} }
      }
    }
  }
  shortcuts.registerShortcut(store, clipboardAndCapture);
}

function register(deps) {
  const { store, windowManager, shortcuts, saveUserSettings, loadUserSettings, mergeUserSettings, clipboardAndCapture } = deps;

  try { require('../lib/backdrop').setGlassAlpha(glassTintFor(store)); } catch {}

  try {
    if (!store.get('_stripAlwaysShowReset1')) {
      const ss = store.get('stripSettings', {});
      if (ss && ss.alwaysShow === true) store.set('stripSettings', { ...ss, alwaysShow: false });
      if (store.get('stripAlwaysShow', false) === true) store.set('stripAlwaysShow', false);
      store.set('_stripAlwaysShowReset1', true);
      store.set('_settingsModifiedAt', Date.now());
      console.log('[settings] strip "always show" reset to off (one-time; it was on by a wrong default)');
    }
  } catch {}

  const pushSettingsToCloud = (reason) => {
    const userId = store.get("dbUserId");
    if (!userId) return;
    if (!state.settingsHydrated) {
      console.warn(`[SYNC] push (${reason}) SKIPPED — not hydrated from cloud yet`);
      return;
    }
    const payload = collectUserSettings(store);
    payload._settingsModifiedAt = store.get('_settingsModifiedAt');
    console.log(`[SYNC] push (${reason}) → cloud`);
    saveUserSettings(userId, payload).catch(e => console.error(`[SYNC] Settings save error (${reason}):`, e.message));
  };
  _pushSettingsToCloud = pushSettingsToCloud;
  require('../lib/companyPolicy').setPersist((reason) => {
    store.set('_settingsModifiedAt', Date.now());
    pushSettingsToCloud(reason);
  });
  let _tintPushTimer = null;
  const pushSettingsDebounced = (reason, ms) => {
    clearTimeout(_tintPushTimer);
    _tintPushTimer = setTimeout(() => pushSettingsToCloud(reason), ms);
  };

  ipcMain.on('glass:set-tint-live', (_e, { alpha } = {}) => {
    try {
      const applied = windowManager.applyGlassTint(alpha);
      store.set(GLASS_TINT_KEY, applied);
      store.set('glassTintChosen', true);
      store.set('_settingsModifiedAt', Date.now());
      pushSettingsDebounced('glass-tint', 1500);
    } catch (e) { console.warn('[glass] tint set failed:', e.message); }
  });

  ipcMain.handle('shortcuts:validate', (_, { target, value }) => {
    try { return shortcuts.validateHotkey(store, target, value); }
    catch (e) { return { ok: true, _error: e?.message }; }
  });

  ipcMain.handle("mic:ready-inputs", () => {
    let access = 'granted';
    try {
      if (process.platform === 'darwin') access = require('../lib/permissionGuard').status('microphone');
      else if (process.platform === 'win32') access = require('electron').systemPreferences.getMediaAccessStatus('microphone') === 'denied' ? 'denied' : 'granted';
    } catch { access = 'unknown'; }
    return {
      enabled: false,
      access,
      onboarded: !!store.get("onboardingComplete"),
    };
  });

  ipcMain.handle("get-settings", () => ({
    userName: store.get("userName"),
    useCases: store.get("useCases"),
    onboardingComplete: store.get("onboardingComplete"),
    alwaysOnTop: store.get("alwaysOnTop"),
    opacity: store.get("opacity"),
    startMinimized: store.get("startMinimized"),
    ...(() => {
      try {
        const lg = require('../lib/liquidGlass');
        const d = lg.decide(store);
        return {
          liquidGlass: d.mode === 'on' || (d.mode === 'auto' && d.use),
          liquidGlassNote: d.mode === 'auto' && !d.use && lg.isSupported() ? d.reason : null,
        };
      } catch { return { liquidGlass: false, liquidGlassNote: null }; }
    })(),
    liquidGlassSupported: (() => { try { const lg = require('../lib/liquidGlass'); return lg.isSupported() && !!lg.load(); } catch { return false; } })(),
    liquidGlassActive: !!state.mainWindowLiquidGlass,
    shortcut: shortcuts.usableHotkey(store.get("shortcut"), 'main'),
    dictationShortcut: shortcuts.usableHotkey(store.get("dictationShortcut"), 'dictation'),
    defaultShortcut: shortcuts.DEFAULT_MAIN_SHORTCUT,
    defaultDictationShortcut: shortcuts.DEFAULT_DICTATION_SHORTCUT,
    hotkeyAlternatives: shortcuts.hotkeyAlternatives(process.platform),
    vadSilenceMs: store.get("vadSilenceMs"),
    vadMaxSeconds: store.get("vadMaxSeconds"),
    floatingBtnEnabled: store.get("floatingBtnEnabled", true),
    magicDotEnabled: require('../lib/companyPolicy').isOn('magicDot'),
    companyPolicy: require('../lib/companyPolicy').snapshot(),
    theme: store.get("theme", "dark"),
    preferredModel: currentPick(store.get("preferredModel", store.get("stripSettings", {}).preferredModel || "auto")),
    glassTint: glassTintFor(store),
    styleSettings: store.get("styleSettings", {}),
    writingRules: store.get("writingRules", []),
    launchAtLogin: app.isPackaged ? app.getLoginItemSettings().openAtLogin : false,
    assistantEnabled: _assistantAvailable() && store.get("assistantEnabled") === true,
    assistantSpeakQuestions: store.get("assistantSpeakQuestions") !== false,
    assistantMicAnswers: store.get("assistantMicAnswers") !== false,
    assistantSupported: _assistantAvailable() && process.platform === "darwin",
  }));

  ipcMain.handle("get-server-health", async () => {
    const base = (process.env.API_BASE_URL || 'http://localhost:5050').replace(/\/$/, '');
    const t0 = Date.now();
    try {
      const res = await fetch(base + '/health', { signal: AbortSignal.timeout(6000) });
      let body = null;
      try { body = await res.json(); } catch {}
      return { ok: res.ok && body && body.status === 'ok', status: (body && body.status) || `http ${res.status}`, ms: Date.now() - t0, version: body && body.version, commit: body && body.commit };
    } catch (e) {
      return { ok: false, status: 'unreachable', ms: Date.now() - t0, error: (e && e.name === 'TimeoutError') ? 'timed out' : ((e && e.message) || 'no connection') };
    }
  });

  ipcMain.handle("get-app-version", () => ({
    version: app.getVersion(),
    commit: (process.env.BUILD_COMMIT || '').slice(0, 7) || null,
    packaged: !!app.isPackaged,
    platform: process.platform,
  }));

  ipcMain.handle("save-settings", (_, settings) => {
    if (settings.theme !== undefined) store.set("theme", settings.theme);
    if (settings.styleSettings !== undefined && typeof settings.styleSettings === 'object')
      store.set("styleSettings", settings.styleSettings);
    if (settings.writingRules !== undefined && Array.isArray(settings.writingRules)) {
      store.set("writingRules", settings.writingRules);
      state.sendToWindow(state.mainWindow, 'writing-rules-changed');
    }
    if (settings.userName !== undefined) store.set("userName", settings.userName);
    if (settings.useCases !== undefined) store.set("useCases", settings.useCases);
    if (settings.alwaysOnTop !== undefined) {
      store.set("alwaysOnTop", settings.alwaysOnTop);
      if (state.mainWindow) state.mainWindow.setAlwaysOnTop(settings.alwaysOnTop);
    }
    if (settings.opacity !== undefined) {
      const opacity = Math.min(1, Math.max(0.1, settings.opacity));
      store.set("opacity", opacity);
      if (state.mainWindow) state.mainWindow.setOpacity(opacity);
    }
    if (settings.startMinimized !== undefined)
      store.set("startMinimized", settings.startMinimized);
    if (settings.liquidGlass !== undefined) store.set("liquidGlass", !!settings.liquidGlass);
    if (settings.assistantEnabled !== undefined) store.set("assistantEnabled", _assistantAvailable() && settings.assistantEnabled === true);
    if (settings.assistantSpeakQuestions !== undefined) store.set("assistantSpeakQuestions", !!settings.assistantSpeakQuestions);
    if (settings.assistantMicAnswers !== undefined) store.set("assistantMicAnswers", !!settings.assistantMicAnswers);
    if (settings.vadSilenceMs !== undefined)
      store.set("vadSilenceMs", settings.vadSilenceMs);
    if (settings.vadMaxSeconds !== undefined)
      store.set("vadMaxSeconds", settings.vadMaxSeconds);
    if (settings.floatingBtnEnabled !== undefined) {
      store.set("floatingBtnEnabled", settings.floatingBtnEnabled);
      windowManager.setPillVisible(!!settings.floatingBtnEnabled, store);
    }
    if (settings.preferredModel !== undefined) {
      const canonical = currentPick(settings.preferredModel);
      store.set("preferredModel", canonical);
      const _ss = { ...store.get("stripSettings", {}), preferredModel: canonical };
      store.set("stripSettings", _ss);
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send("strip-settings-updated", { ...STRIP_DEFAULTS, ..._ss });
      }
    }
    const _policy = require('../lib/companyPolicy');
    if (settings.magicDotEnabled !== undefined && _policy.active()) {
      const r = _policy.setMine('magicDot', settings.magicDotEnabled !== false, { persist: false });
      if (!r.ok) {
        state.sendToWindow(state.miniStripWindow, 'settings:magic-dot-changed', r.on);
        state.sendToWindow(state.mainWindow, 'settings:magic-dot-changed', r.on);
      }
    } else if (settings.magicDotEnabled !== undefined) {
      store.set("magicDotEnabled", settings.magicDotEnabled);
      state.sendToWindow(state.miniStripWindow, 'settings:magic-dot-changed', settings.magicDotEnabled);
      state.sendToWindow(state.mainWindow, 'settings:magic-dot-changed', settings.magicDotEnabled);
    }
    if (settings.runningAppsEnabled !== undefined && _policy.active()) {
      _policy.setMine('runningApps', settings.runningAppsEnabled !== false, { persist: false });
    }
    if (settings.launchAtLogin !== undefined && app.isPackaged) {
      store.set('launchAtLogin', !!settings.launchAtLogin);
      require('../lib/loginItem').setLoginItem(app, !!settings.launchAtLogin);
    }
    if (settings.shortcut !== undefined)
      store.set("shortcut", shortcuts.normalizeShortcutTypo(settings.shortcut));
    if (settings.dictationShortcut !== undefined)
      store.set("dictationShortcut", shortcuts.normalizeShortcutTypo(settings.dictationShortcut));
    if (settings.shortcut !== undefined || settings.dictationShortcut !== undefined) {
      shortcuts.registerShortcut(store, clipboardAndCapture);
    }
    store.set('_settingsModifiedAt', Date.now());
    pushSettingsToCloud('save-settings');
    return true;
  });

  ipcMain.handle("get-theme", () => {
    const t = store.get("theme", "dark");
    return t;
  });

  ipcMain.handle("get-strip-settings", () => _stripSettingsOut(store.get("stripSettings", {})));

  ipcMain.handle("strip:set-scale", (_, { scale, preview, commit } = {}) => {
    try { return windowManager.setStripScale(store, scale, { preview: !!preview, commit: !!commit }); }
    catch { return windowManager.STRIP_SCALE_DEFAULT; }
  });

  let _livePending = null;
  let _liveScheduled = false;
  ipcMain.on("strip:set-scale-live", (_, { scale } = {}) => {
    _livePending = scale;
    if (_liveScheduled) return;
    _liveScheduled = true;
    setImmediate(() => {
      _liveScheduled = false;
      const s = _livePending;
      _livePending = null;
      if (s == null) return;
      try { windowManager.setStripScale(store, s, {}); } catch {}
    });
  });
  ipcMain.handle("strip:get-scale", () => {
    try { return store.get('stripScale', windowManager.STRIP_SCALE_DEFAULT); }
    catch { return windowManager.STRIP_SCALE_DEFAULT; }
  });

  ipcMain.handle("ui:set-scale", (_, { mode } = {}) => {
    try { return windowManager.setUiScaleMode(store, mode); }
    catch { return 1; }
  });
  ipcMain.handle("ui:get-scale", () => {
    try {
      return {
        mode: store.get('uiScaleMode', 'auto'),
        applied: windowManager.applyUiScale(state.mainWindow, store),
      };
    } catch { return { mode: 'auto', applied: 1 }; }
  });

  ipcMain.handle("save-strip-settings", (_, settings) => {
    const current = store.get("stripSettings", {});
    const merged = { ...STRIP_DEFAULTS, ...current, ...settings };
    if (merged.preferredModel !== undefined) merged.preferredModel = currentPick(merged.preferredModel);
    store.set("stripSettings", merged);
    if (settings.preferredModel !== undefined) store.set("preferredModel", merged.preferredModel);
    if (settings.alwaysShow !== undefined) store.set("stripAlwaysShow", settings.alwaysShow);
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send("strip-settings-updated", merged);
    }
    if (settings.stripHotkey !== undefined) {
      shortcuts.registerShortcut(store, clipboardAndCapture);
    }

    const prevAlwaysShow = current.alwaysShow ?? STRIP_DEFAULTS.alwaysShow;
    if (settings.alwaysShow === true && !prevAlwaysShow) {
      windowManager.expandStrip(store, { screenContext: "", mode: "command", by: "person" });
    } else if (settings.alwaysShow === false && prevAlwaysShow === true) {
      windowManager.collapseStrip(store);
    }
    store.set('_settingsModifiedAt', Date.now());
    pushSettingsToCloud('strip-settings');
    return merged;
  });


  ipcMain.handle("user-data:sync", async (_, patch) => {
    const userId = store.get("dbUserId");
    if (!userId || !patch || typeof patch !== 'object') return;
    await mergeUserSettings(userId, patch).catch(e => console.warn('[SYNC] user-data:sync error:', e.message));
  });

  ipcMain.handle("user-data:load", async () => {
    const userId = store.get("dbUserId");
    if (!userId) return {};
    try {
      const settings = await loadUserSettings(userId);
      return {
        _stats:       settings._stats       || null,
        _favs:        settings._favs        || null,
        _activeConvId: settings._activeConvId || null,
      };
    } catch (e) {
      console.warn('[SYNC] user-data:load error:', e.message);
      return {};
    }
  });

  ipcMain.handle("get-clipboard", () => clipboard.readText());
  const _minimizeMain = async () => {
    if (!state.mainWindow) return;
    try { if (state._shieldMainWindowSolid) await state._shieldMainWindowSolid(); } catch {}
    if (state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.minimize();
  };
  ipcMain.handle("hide-window", async () => {
    if (!state.mainWindow) return;
    if (process.platform === "win32") await _minimizeMain();
    else state.mainWindow.hide();
  });
  ipcMain.handle("minimize-window", () => _minimizeMain());

  const RESIZE_MIN_W = 720, RESIZE_MIN_H = 500;
  let _resize = null;
  ipcMain.on("window-resize-begin", (_, edge) => {
    const win = state.mainWindow;
    if (!win || win.isFullScreen() || win.isMaximized() || typeof edge !== 'string') { _resize = null; return; }
    _resize = { edge, start: win.getBounds() };
  });
  ipcMain.on("window-resize-move", (_, dx, dy) => {
    const win = state.mainWindow;
    if (!_resize || !win || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const { edge, start } = _resize;
    let { x, y, width, height } = start;
    if (edge.includes('r')) width = Math.max(RESIZE_MIN_W, start.width + dx);
    if (edge.includes('b')) height = Math.max(RESIZE_MIN_H, start.height + dy);
    if (edge.includes('l')) { width = Math.max(RESIZE_MIN_W, start.width - dx); x = start.x + start.width - width; }
    if (edge.includes('t')) { height = Math.max(RESIZE_MIN_H, start.height - dy); y = start.y + start.height - height; }
    try { win.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }, false); } catch {}
  });
  ipcMain.on("window-resize-end", () => { _resize = null; });
  ipcMain.handle("maximize-window", async () => {
    if (!state.mainWindow) return;
    try { if (state._shieldMainWindowSolid) await state._shieldMainWindowSolid(); } catch {}
    if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
    if (state.mainWindow.isMaximized()) state.mainWindow.unmaximize();
    else state.mainWindow.maximize();
  });
  ipcMain.handle("close-window", async () => {
    if (!state.mainWindow) return;
    if (process.platform === "win32") await windowManager.hideMainToTray(store);
    else state.mainWindow.hide();
  });

  ipcMain.handle("onboarding:minimize", () => {
    if (state.onboardingWindow && !state.onboardingWindow.isDestroyed()) {
      state.onboardingWindow.minimize();
    }
  });
  ipcMain.handle("onboarding:maximize", () => {
    if (state.onboardingWindow && !state.onboardingWindow.isDestroyed()) {
      if (state.onboardingWindow.isMaximized()) {
        state.onboardingWindow.unmaximize();
      } else {
        state.onboardingWindow.maximize();
      }
    }
  });
  ipcMain.handle("onboarding:close", () => {
    if (state.onboardingWindow && !state.onboardingWindow.isDestroyed()) {
      state.onboardingWindow.close();
    }
  });

  ipcMain.on("window-drag", (_, { dx, dy }) => {
    if (!state.mainWindow) return;
    const [x, y] = state.mainWindow.getPosition();
    state.mainWindow.setPosition(x + dx, y + dy);
  });

  let _captureWebContents = null;
  let _captureMouseListener = null;
  let _captureFnOff = null;

  ipcMain.on("shortcut-capture-begin", (event) => {
    const { globalShortcut } = require('electron');
    globalShortcut.unregisterAll();
    state.shortcutCaptureActive = true;
    _captureWebContents = event.sender;
    _captureMouseListener = (e) => {
      if (!_captureWebContents || _captureWebContents.isDestroyed()) return;
      _captureWebContents.send('shortcut-mouse-capture', { button: e.button });
    };
    uIOhook.on('mousedown', _captureMouseListener);
    try {
      const fnKey = require('../lib/fnKey');
      if (fnKey.available()) {
        if (_captureFnOff) _captureFnOff();
        _captureFnOff = fnKey.onChange(({ down }) => {
          if (!_captureWebContents || _captureWebContents.isDestroyed()) return;
          _captureWebContents.send('shortcut-fn-capture', { down });
        });
        fnKey.want('capture', true);
      }
    } catch (e) { console.warn(`[settings] Fn capture: ${e && e.message}`); }
  });

  ipcMain.on("shortcut-capture-end", () => {
    state.shortcutCaptureActive = false;
    if (_captureMouseListener) {
      uIOhook.off('mousedown', _captureMouseListener);
      _captureMouseListener = null;
    }
    if (_captureFnOff) { _captureFnOff(); _captureFnOff = null; }
    _captureWebContents = null;
    try {
      shortcuts.registerShortcut(store, clipboardAndCapture);
    } catch (e) {
      console.error("Failed to resume shortcuts:", e.message);
    }
    try { require('../lib/fnKey').want('capture', false); } catch { }
    try {
      if (typeof state.registerQuickDotShortcuts === 'function') state.registerQuickDotShortcuts();
    } catch (e) {
      console.error("Failed to resume QuickDot shortcuts:", e.message);
    }
  });

  ipcMain.on("push-theme-to-strip", (_, { theme }) => {
    state.currentAppTheme = theme;
    store.set("theme", theme);
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send("strip-theme-changed", theme);
    }
  });

  ipcMain.on("strip-set-theme", (_, { theme }) => {
    state.currentAppTheme = theme;
    store.set("theme", theme);
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.mainWindow.webContents.send("theme-changed", theme);
    }
    store.set('_settingsModifiedAt', Date.now());
    pushSettingsToCloud('strip-theme');
  });

  ipcMain.on("set-always-show-strip", (_, { enabled }) => {
    store.set("stripAlwaysShow", !!enabled);

    if (enabled) {
      windowManager.expandStrip(store, { screenContext: "", mode: "command", by: "person" });
    } else {
      windowManager.collapseStrip(store);
    }
  });

  ipcMain.on("strip-request-focus", () => {
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.focus();
    }
  });

  ipcMain.on("strip-release-focus", () => {});
}

module.exports = { register, resetUserSettings, collectUserSettings, applyUserSettings, USER_SETTINGS_DEFAULTS, glassTintFor };
