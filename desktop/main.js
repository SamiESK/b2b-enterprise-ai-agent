const _path = require("path");
const _envPath = process.resourcesPath && require("fs").existsSync(_path.join(process.resourcesPath, ".env"))
  ? _path.join(process.resourcesPath, ".env")
  : _path.join(__dirname, "..", ".env");
require("dotenv").config({ path: _envPath });

try {
  const _app = require("electron").app;
  const _ed = require("./lib/edition").detect();
  _app.setName(_ed.company ? _ed.company.name : (_ed.enterprise ? _app.getName() : "QuickMind"));
  if (!_app.isPackaged) {
    const _dir = _ed.company ? `quickmind-company-${_ed.company.id.slice(0, 8)}` : (_ed.enterprise ? "quickmind-enterprise" : "quickmind");
    try { _app.setPath("userData", _path.join(_app.getPath("appData"), _dir)); } catch {}
  } else if (_ed.bundled && _ed.company && _ed.company.dataDir) {
    try { _app.setPath("userData", require("./lib/companyDataDir").resolve({ appData: _app.getPath("appData"), name: _ed.company.name, dataDir: _ed.company.dataDir })); } catch {}
  }
} catch {}

console.log(`[build] commit=${process.env.BUILD_COMMIT || (() => {
  try { return require('child_process').execSync('git rev-parse --short HEAD', { cwd: __dirname, encoding: 'utf8' }).trim() + ' (dev)'; }
  catch { return 'dev'; }
})()}`);

if (require("electron").app.isPackaged) {
  const _fs = require("fs");
  const _logDir = _path.join(require("electron").app.getPath("userData"));
  const _logFile = _path.join(_logDir, "quickmind.log");
  try { if (_fs.existsSync(_logFile) && _fs.statSync(_logFile).size > 500_000) _fs.writeFileSync(_logFile, ''); } catch {}
  const _appendLog = (chunk) => { try { _fs.appendFileSync(_logFile, chunk); } catch {} };
  const _origOut = process.stdout.write.bind(process.stdout);
  const _origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk, ...args) => { _appendLog(chunk); return _origOut(chunk, ...args); };
  process.stderr.write = (chunk, ...args) => { _appendLog(chunk); return _origErr(chunk, ...args); };
  _appendLog(`\n\n=== QuickMind launched ${new Date().toISOString()} ===\n`);
}

for (const _method of ['log', 'info', 'warn', 'error', 'debug']) {
  const _orig = console[_method].bind(console);
  console[_method] = (...args) => {
    if (_method === 'error' && typeof args[0] === 'string' && args[0].includes('Autofill.')) return;
    _orig(`[${new Date().toISOString()}]`, ...args);
  };
}

const { syncLog: _syncCrashLog, breadcrumb: _breadcrumb } = require("./lib/crashLog");
_breadcrumb("main.js loaded — pre-app init");
if (process.env.QM_CRASHREPORTER === "1") {
  try {
    const { crashReporter } = require("electron");
    crashReporter.start({ productName: "QuickMind", companyName: "QuickMind", uploadToServer: false, compress: true });
  } catch (e) { }
}
try {
  const _crashDir = require("electron").app.getPath("crashDumps");
  const _fsC = require("fs");
  const _scan = (dir) => { try { return _fsC.readdirSync(dir).map((n) => _path.join(dir, n)); } catch { return []; } };
  const _dumps = [..._scan(_path.join(_crashDir, "reports")), ..._scan(_path.join(_crashDir, "completed")), ..._scan(_crashDir)]
    .filter((p) => p.endsWith(".dmp"))
    .map((p) => { try { return { p, t: _fsC.statSync(p).mtimeMs }; } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => b.t - a.t);
  if (_dumps.length) {
    const line = `[crash] ${_dumps.length} native crash dump(s) on disk. Most recent: ${_dumps.slice(0, 3).map((d) => `${new Date(d.t).toISOString()} ${d.p}`).join(" | ")}`;
    console.error(line);
    _syncCrashLog(line);
  }
} catch {}

process.on('unhandledRejection', (reason, promise) => {
  console.error('[unhandledRejection]', reason);
  _syncCrashLog(`[unhandledRejection] ${(reason && reason.stack) || reason}`);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  _syncCrashLog(`[uncaughtException] ${(err && err.stack) || err}`);
});

const {
  app,
  BrowserWindow,
  globalShortcut,
  nativeImage,
  ipcMain,
} = require("electron");
const path = require("path");
const Store = require("electron-store");


try { app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required'); } catch {}

const QM_DEVTOOLS = process.env.QM_DEVTOOLS === "1" || process.argv.includes("--devtools");
const _RENDERER_LEVELS = { debug: "debug", info: "info", warning: "warn", error: "error" };

function _winLabel(contents) {
  try {
    const win = BrowserWindow.fromWebContents(contents);
    if (!win) return "webContents";
    return win.getTitle() || `win#${win.id}`;
  } catch {
    return "webContents";
  }
}

app.on("child-process-gone", (_e, details) => {
  const line = `[child-process-gone] type=${details.type} reason=${details.reason} exitCode=${details.exitCode} name=${details.name || ""}`;
  console.error(line);
  _syncCrashLog(line);
});

app.on("web-contents-created", (_event, contents) => {
  contents.on("render-process-gone", (_e, details) => {
    const line = `[render-gone] ${_winLabel(contents)}: reason=${details.reason} exitCode=${details.exitCode}`;
    console.error(line);
    _syncCrashLog(line);
  });
  contents.on("unresponsive", () => {
    console.warn(`[renderer] unresponsive: ${_winLabel(contents)}`);
  });
  contents.on("preload-error", (_e, preloadPath, err) => {
    console.error(`[preload-error] ${preloadPath}: ${err && err.message}`);
  });

  if (!QM_DEVTOOLS) return;

  contents.on("console-message", ({ level, message, lineNumber: line, sourceId }) => {
    const tag = _RENDERER_LEVELS[level] || "log";
    const src = sourceId ? `${String(sourceId).split(/[\\/]/).pop()}:${line}` : "";
    console.log(`[renderer:${tag}] ${_winLabel(contents)} ${message}${src ? `  (${src})` : ""}`);
  });

  contents.once("did-finish-load", () => {
    try { contents.openDevTools({ mode: "detach", activate: false }); } catch {}
  });
});
const { detectAndParse } = require("./conversationParser");
const serverPath = app.isPackaged
  ? path.join(__dirname, "server")
  : path.join(__dirname, "..", "server");
const { streamAICommand: _streamAICommandRaw, streamQuickDot: _streamQuickDotRaw, checkHealth, transcribeAudioViaAPI: _transcribeRaw, synthesizeSpeechViaAPI: _synthesizeRaw, chatViaAPI: _chatViaAPIRaw, logDictationPairViaAPI, summarizeMeeting: _summarizeMeetingRaw, resummarizeMeeting: _resummarizeMeetingRaw, getMeetings, getDailyBrief, liveNotes } = require(path.join(serverPath, "apiClient"));
const brand = require("./lib/brand");
try {
  brand.init(app, { setCompanyId: require(path.join(serverPath, "apiClient")).setCompanyId });
  if (brand.isEnterprise()) require(path.join(serverPath, "apiClient")).setClientInfo({ version: app.getVersion(), platform: process.platform });
  brand.registerIpc(ipcMain);
  if (brand.isEnterprise()) console.log(`[brand] company app: ${brand.get().name || "(not activated yet)"}`);
} catch (e) { console.warn("[brand] init failed:", e.message); }
const { trackGenerator: _trackGen, trackAsync: _trackAsync } = require("./lib/updateRestart");
const streamAICommand = _trackGen("a command", _streamAICommandRaw);
const streamQuickDot = _trackGen("a QuickDot answer", _streamQuickDotRaw);
const chatViaAPI = _trackAsync("a chat request", _chatViaAPIRaw);
const transcribeAudioViaAPI = _trackAsync("a transcription", _transcribeRaw);
const synthesizeSpeechViaAPI = _trackAsync("speech playback", _synthesizeRaw);
const summarizeMeeting = _trackAsync("a meeting write-up", _summarizeMeetingRaw);
const resummarizeMeeting = _trackAsync("a meeting write-up", _resummarizeMeetingRaw);
const _liveChat = streamAICommand;
const { uIOhook } = require("uiohook-napi");
const conversationMatcher = require("./conversationMatcher");
const { upsertUser, saveConversation, deleteConversation, clearConversations, fetchConversations, syncLocalToCloud, saveUserSettings, loadUserSettings, mergeUserSettings, runMigrations, setAuthToken, setRefreshToken, setOnTokenRefreshed, getDeepgramToken, warmDictation, flushQueue, submitTicket, getTickets, getSubscription, getActiveConversation, startNewConversation, setActiveConversation, clearActiveConversation, getMemories, deleteMemoryEntry, updateMemoryEntry, clearMemories, clearSnippets, clearDictionary, clearNotes, clearMeetings, getMemoryGraph, extractMemoriesFromImport, getSnippets, addSnippet, deleteSnippet, getDictionary, addDictionaryWord, deleteDictionaryWord, getNotes, createNote, updateNote, deleteNote, getQuickDotPromptsAPI, saveQuickDotPromptAPI, deleteQuickDotPromptAPI, resetQuickDotPromptsAPI, getIntegrations, getIntegrationAuthUrl, disconnectIntegration, executeIntegrationAction: _executeIntegrationActionRaw, listMcpServers, removeMcpServer, refreshMcpServerTools, executeMcpToolCall: _executeMcpToolCallRaw, getReminders, createReminder, getDueReminders, dismissReminder, markReminderRead, markAllRemindersRead, archiveAllReminders, fireReminder, deleteReminder, clearReminders } = require(path.join(serverPath, "apiClient"));
const executeIntegrationAction = _trackAsync("an app action", _executeIntegrationActionRaw);
const executeMcpToolCall = _trackAsync("an app action", _executeMcpToolCallRaw);

const _shortcutDefaults = require('./lib/shortcuts');

const store = new Store({
  defaults: {
    userName: "",
    useCases: [],
    onboardingComplete: false,
    alwaysOnTop: false,
    opacity: 1.0,
    windowBounds: null,
    startMinimized: false,
    shortcut: _shortcutDefaults.DEFAULT_MAIN_SHORTCUT,
    dictationShortcut: _shortcutDefaults.DEFAULT_DICTATION_SHORTCUT,
    vadSilenceMs: 2500,
    vadMaxSeconds: 12,
    floatingBtnEnabled: true,
    chatHistory: [],
    theme:             "dark",
    importedConversations: [],
    deletedConversationIds: [],
    stripAlwaysShow:   false,
    stripAutoDismiss:  true,
    stripDismissDelay: 5,
    stripAutoReplace:  false,
    stripAutoCopy:     false,
    stripOpacity:      100,
    stripChips: ["Summarize","Explain","Rewrite professionally","Fix grammar","Make it shorter","Draft a reply"],
    assistantEnabled: false,
    assistantSpeakQuestions: true,
    assistantMicAnswers: true,
  },
});

const authRemember = require('./lib/authRemember');
authRemember.init(store);

const companyPolicy = require('./lib/companyPolicy');
companyPolicy.init({ store, isEnterprise: () => brand.isEnterprise(), signedIn: () => !!store.get('authUser') });
companyPolicy.setFetcher(() => require(path.join(serverPath, 'apiClient')).enterprisePolicies());
const serverFeatures = require('./lib/serverFeatures');
if (serverFeatures.init({ store }).length) brand.featuresChanged();
serverFeatures.onChange(({ changed }) => {
  brand.featuresChanged();
  if (changed.includes('voice')) {
    try { if (state.mainWindow && !state.mainWindow.isDestroyed()) shortcuts.registerShortcut(store, clipboardAndCapture); } catch (e) { console.warn('[company-features] hotkeys:', e.message); }
    try { require('./lib/trayController').refresh('all'); } catch {}
  }
});
require(path.join(serverPath, 'apiClient')).setOnFeatureOff((feature) => {
  serverFeatures.refused(feature, { reason: `the server refused ${feature} as turned off` });
});

conversationMatcher.init({ chatCompletionWithMessages: chatViaAPI, store });

const state = require('./lib/appState');
const windowManager = require('./lib/windowManager');
const { quickDotOwnsReopen } = require('./lib/quickDotReopen');
const backdrop = require('./lib/backdrop');
try {
  if (!store.get('glassResetV1', false)) {
    store.set('disableNativeGlass', false);
    store.set('glassResetV1', true);
  }
  windowManager.setGlassDisabled(store.get('disableNativeGlass', false));
  backdrop.setDisabled(store.get('disableNativeGlass', false));
} catch {}
const shortcuts = require('./lib/shortcuts');
const { getSelectedText } = require('./lib/clipboard');
const { captureScreenContextFromActiveWindow } = require('./lib/screenCapture');

const { register: ipcAuthRegister, secureGet: secureGetToken } = require('./ipc/auth');
const ipcAuth             = { register: ipcAuthRegister };
const ipcSettings         = require('./ipc/settings');
const ipcFiles            = require('./ipc/files');
const ipcShare            = require('./ipc/share');
const ipcMemory           = require('./ipc/memory');
const ipcSnippets         = require('./ipc/snippets');
const ipcDictionary       = require('./ipc/dictionary');
const ipcNotes            = require('./ipc/notes');
const ipcConversations    = require('./ipc/conversations');
const ipcImportedConvs    = require('./ipc/importedConversations');
const ipcPill             = require('./ipc/pill');
const ipcStrip            = require('./ipc/strip');
const ipcIntegrations     = require('./ipc/integrations');
const ipcMcp              = require('./ipc/mcp');
const ipcMeeting          = require('./lib/companyFeatures').meetingsIpc();
const ipcMagicDot         = require('./ipc/magicDot');
const ipcContextPicker    = require('./ipc/contextPicker');
const ipcMemoryDock       = require('./ipc/memoryDock');
const ipcMemoryDetail     = require('./ipc/memoryDetail');
const ipcNotifWindow      = require('./ipc/notifWindow');
const ipcTransformsWindow = require('./ipc/transformsWindow');
const ipcAccountWindow    = require('./ipc/accountWindow');
const ipcNotifyBud        = require('./ipc/notifyBud');
const ipcReminders        = require('./ipc/reminders');

const clipboardAndCapture = { getSelectedText, captureScreenContextFromActiveWindow };

const { resetUserSettings, collectUserSettings, applyUserSettings } = ipcSettings;

const resetUserSettingsBound    = (s = store) => resetUserSettings(s);
const collectUserSettingsBound  = (s = store) => collectUserSettings(s);
const applyUserSettingsBound    = (settings)  => applyUserSettings(store, settings, { windowManager, shortcuts, clipboardAndCapture });

if (process.platform === 'win32') app.setAppUserModelId(require('./lib/edition').appUserModelId());

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  _breadcrumb("single-instance lock not acquired → app.exit(0) (another instance running)");
  app.exit(0);
}

if (brand.isEnterprise()) {
  console.log('[protocol] a company\'s app leaves quickmind:// to QuickMind');
} else if (process.defaultApp && process.env.QM_NO_PROTOCOL_REGISTER === '1') {
  console.log('[protocol] QM_NO_PROTOCOL_REGISTER=1 — leaving quickmind:// registered to whatever owns it');
} else if (process.defaultApp && process.argv.length >= 2) {
  app.setAsDefaultProtocolClient("quickmind", process.execPath, [path.resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient("quickmind");
}


const { saveToChatHistory } = ipcConversations.register({
  store,
  saveConversation,
  deleteConversation,
  clearConversations,
  clearMemories,
  clearSnippets,
  clearDictionary,
  clearNotes,
  clearMeetings,
  clearReminders,
  mergeUserSettings,
  resetQuickDotPromptsAPI,
  getActiveConversation,
  startNewConversation,
  setActiveConversation,
  clearActiveConversation,
  submitTicket,
  getTickets,
  getSubscription,
  chatViaAPI,
  streamAICommand,
});

ipcSettings.register({
  store,
  windowManager,
  shortcuts,
  saveUserSettings,
  loadUserSettings,
  mergeUserSettings,
  clipboardAndCapture,
});

const authApi = ipcAuth.register({
  store,
  windowManager,
  shortcuts,
  startMacContextWatchers,
  resetUserSettings: resetUserSettingsBound,
  applyUserSettings: applyUserSettingsBound,
  collectUserSettings: ipcSettings.collectUserSettings,
  settingsModule: ipcSettings,
  serverPath,
  clipboardAndCapture,
});

ipcFiles.register({ api: () => require(path.join(serverPath, 'apiClient')) });
ipcShare.register();
try { require('./ipc/insightsIcons').register(); } catch (e) { console.warn('[insights-icons] register failed:', e.message); }

ipcMemory.register({
  store,
  getMemories,
  deleteMemoryEntry,
  updateMemoryEntry,
  clearMemories,
  getMemoryGraph,
});

ipcSnippets.register({ store, getSnippets, addSnippet, deleteSnippet });
const _dictionaryOps = ipcDictionary.register({ store, getDictionary, addDictionaryWord, deleteDictionaryWord });
state.deleteDictionaryEntry = _dictionaryOps.deleteEntry;
state.noteDictionaryWordAdded = _dictionaryOps.noteAdded;
state.applyDictionaryServerAdd = (entry) => {
  const e = _dictionaryOps.noteServerAdded(entry);
  if (e) { try { if (state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.webContents.send('dictionary-changed'); } catch {} }
  return e;
};
state.addDictionaryEntry = _dictionaryOps.addEntry;
ipcNotes.register({ store, getNotes, createNote, updateNote, deleteNote, streamQuickDot });

ipcIntegrations.register({ getIntegrations, getIntegrationAuthUrl, disconnectIntegration, executeIntegrationAction, connectIntegrationAppBound: authApi && authApi.connectIntegrationAppBound });
ipcMcp.register({ listMcpServers, removeMcpServer, refreshMcpServerTools, executeMcpToolCall, connectMcpServerAppBound: authApi && authApi.connectMcpServerAppBound });
try { require('./ipc/aiApps').register({ api: require(path.join(serverPath, 'apiClient')) }); } catch (e) { console.warn('[ai-apps] register failed:', e.message); }
try { require('./ipc/enterprise').register({ ipcMain, api: require(path.join(serverPath, 'apiClient')), auth: authApi }); } catch (e) { console.warn('[enterprise] register failed:', e.message); }
try { require('./ipc/companyPolicy').register({ ipcMain, BrowserWindow }); } catch (e) { console.warn('[company-policy] register failed:', e.message); }
try { require('./ipc/aiKeys').register({ api: require(path.join(serverPath, 'apiClient')) }); } catch (e) { console.warn('[ai-keys] register failed:', e.message); }
try { require('./ipc/canvas').register({ ipcMain, api: require(path.join(serverPath, 'apiClient')), state: require('./lib/appState'), activateMainWindow: require('./lib/windowManager').activateMainWindow }); } catch (e) { console.warn('[canvas] register failed:', e.message); }
try {
  const _driveApi = require(path.join(serverPath, 'apiClient'));
  ipcMain.handle('google-drive:save', (_e, payload) => {
    if (!payload || typeof payload !== 'object') return { ok: false, error: 'Nothing to save' };
    const p = payload.base64
      ? { filename: String(payload.filename || ''), mime: String(payload.mime || ''), base64: String(payload.base64) }
      : (payload.spec && typeof payload.spec === 'object' ? { spec: payload.spec } : null);
    if (!p) return { ok: false, error: 'Nothing to save' };
    return _driveApi.saveFileToDrive(p);
  });
} catch (e) { console.warn('[drive-save] register failed:', e.message); }
try { require('./ipc/pictures').register({ ipcMain, api: require(path.join(serverPath, 'apiClient')), clipboard: require('electron').clipboard, nativeImage }); } catch (e) { console.warn('[pictures] register failed:', e.message); }
ipcMeeting.register({ store, summarizeMeeting, resummarizeMeeting, getMeetings, getSubscription, liveNotes, liveChat: _liveChat });
require('./ipc/dailyBrief').register({ store, getDailyBrief });
ipcMagicDot.register({ store, streamAICommand, streamQuickDot, getQuickDotPromptsAPI, saveQuickDotPromptAPI, deleteQuickDotPromptAPI, resetQuickDotPromptsAPI });
ipcContextPicker.register({ store });
ipcMemoryDock.register();
ipcMemoryDetail.register();
ipcNotifWindow.register();
ipcTransformsWindow.register();
ipcAccountWindow.register();
ipcNotifyBud.register();
ipcReminders.register({ store, getReminders, createReminder, getDueReminders, dismissReminder, markReminderRead, markAllRemindersRead, archiveAllReminders, fireReminder, deleteReminder, clearReminders });
try { require('./ipc/tasks').register({ api: require(path.join(serverPath, 'apiClient')) }); } catch (e) { console.warn('[tasks] register failed:', e.message); }
try { require('./ipc/micWatch').register(); } catch (e) { console.warn('[mic-watch] register failed:', e.message); }
try {
  const updates = require('./lib/companyFeed').updatesFor(brand.edition());
  brand.setUpdates(updates.enabled && brand.isEnterprise());
  require('./ipc/updater').register({ disabled: updates.enabled ? null : updates.why, company: updates.company, setClientInfo: brand.isEnterprise() ? require(path.join(serverPath, "apiClient")).setClientInfo : null });
} catch (e) { console.warn('[updater] register failed:', e.message); }

ipcImportedConvs.register({
  store,
  conversationMatcher,
  detectAndParse,
  syncLocalToCloud,
  extractMemoriesFromImport,
});

ipcPill.register({
  store,
  windowManager,
  conversationMatcher,
  streamAICommand,
  transcribeAudioViaAPI,
  chatViaAPI,
  addDictionaryWord,
  saveToChatHistory,
  isAnyPillRecording: shortcuts.isAnyPillRecording,
  warmDictation,
  logDictationPair: (data) => logDictationPairViaAPI(data).catch(err => console.error('[logDictationPair] API error:', err?.message || err)),
});

ipcMain.handle('synthesize-speech', async (_e, { text } = {}) => {
  try { if (!require('./lib/companyFeatures').has('voice')) return { error: 'voice_off' }; } catch {}
  const t = String(text || '').trim();
  console.log(`[synthesize-speech] request: ${t.length} chars`);
  try {
    if (!t) return { error: 'empty' };
    const _t0 = Date.now();
    const { audioBase64, mime } = await synthesizeSpeechViaAPI(t);
    console.log(`[synthesize-speech] ok in ${Date.now() - _t0}ms: ${audioBase64 ? audioBase64.length : 0} b64 chars, mime=${mime}`);
    if (!audioBase64) return { error: 'no_audio' };
    return { audioBase64, mime };
  } catch (err) {
    console.error('[synthesize-speech] FAILED:', err?.message || err);
    return { error: String(err?.message || 'tts_failed') };
  }
});

ipcStrip.register({
  store,
  conversationMatcher,
  streamAICommand,
  checkHealth,
  saveToChatHistory,
});

try {
  const agentStep = _trackAsync('an Assistant step', require(path.join(serverPath, 'apiClient')).agentStep);
  require('./ipc/assistant').register({ store, transcribeAudioViaAPI, synthesizeSpeechViaAPI, agentStep });
} catch (e) { console.warn('[assistant] register failed:', e.message); }

if (process.platform === 'win32') ipcStrip.startWin32BrowserTabsPoller();

let _macWatchersStarted = false;
function startMacContextWatchers() {
  if (process.platform !== 'darwin' || _macWatchersStarted) return;
  _macWatchersStarted = true;
  const { warmupMacIconCache, startAllAppsWatcher, startBrowserTabsPoller } = require('./lib/focusTracker');
  (async () => {
    const delays = [600, 2000, 5000, 12000];
    for (const d of delays) {
      await new Promise(r => setTimeout(r, d));
      if (!require('./lib/companyPolicy').isOn('runningApps')) { console.log('[appTracker] running apps are off in this organization\'s app: no warm-up'); break; }
      try { const n = await warmupMacIconCache?.(); if (n && n > 0) break; } catch {}
    }
  })();
  startAllAppsWatcher?.();
  startBrowserTabsPoller?.();

  if (store.get('onboardingComplete') && !store.get('browserDomAccessSetup')) {
    store.set('browserDomAccessSetup', true);
    setTimeout(() => {
      try { require('./lib/macCapture').enableBrowserDomAccessMac?.(); } catch {}
    }, 3500);
  }
}



app.whenReady().then(async () => {
  try { require("./lib/serverTrust").install({ app }); } catch (e) { console.warn("[serverTrust] " + e.message); }

  if (brand.isEnterprise()) {
    try {
      const { session } = require("electron");
      const file = path.join(__dirname, "brand-preload.js");
      if (typeof session.defaultSession.registerPreloadScript === "function") {
        session.defaultSession.registerPreloadScript({ type: "frame", filePath: file });
      } else {
        session.defaultSession.setPreloads([...session.defaultSession.getPreloads(), file]);
      }
    } catch (e) { console.warn("[brand] session preload failed:", e.message); }
    brand.refresh().catch(() => {});
  }
  try {
    const analytics = require('./lib/analytics');
    analytics.track('app_launched');
    analytics.prefetchFlags();
  } catch {}
try {
  _breadcrumb("app ready — entering whenReady");

  try {
    const { checkAndArmSessionStamp } = require("./lib/crashLog");
    const outcome = checkAndArmSessionStamp();
    const { prevClean, prevStartedAt } = outcome;
    if (prevClean === false) {
      console.warn(`[session] previous session (started ${prevStartedAt || 'unknown'}) did NOT shut down cleanly — crash or kill`);
      try { require("./lib/analytics").track("previous_session_crashed"); } catch {}
    } else if (prevClean === true) {
      console.log("[session] previous session shut down cleanly");
    }
    try { backdrop.noteLaunchOutcome(outcome); } catch {}
    try { require('./lib/liquidGlass').noteLaunchOutcome(store, outcome); } catch {}
    try { require('./lib/macSelection').noteLaunchOutcome(outcome); } catch {}
    try { require('./lib/speakerDrivers/nativeMac').noteLaunchOutcome(outcome); } catch {}
  } catch {}

  try { if (authRemember.atLaunch(store)) console.log('[auth] signed out — "Remember me" was off for the last session'); } catch { }

  try { console.log('[backdrop] diagnostics', JSON.stringify(backdrop.diagnostics())); } catch {}

  if (app.isPackaged) {
    const { setLoginItem, pruneStrayStartupShortcuts } = require('./lib/loginItem');
    pruneStrayStartupShortcuts(app);
    if (store.get('launchAtLogin') === undefined) {
      store.set('launchAtLogin',
        store.get('_loginItemSetOnce') ? app.getLoginItemSettings().openAtLogin : true);
    }
    setLoginItem(app, store.get('launchAtLogin', true));
    store.set('_loginItemSetOnce', true);
  }

  if (process.platform === 'darwin' && !brand.isEnterprise()) {
    try {
      const r = require('./lib/askService').installAskService();
      if (r.wrote) console.log(`[ask-service] wrote ${r.path}`);
    } catch (e) { console.warn('[ask-service] install failed:', e.message); }
  }

  const _idleRestart = app.isPackaged ? require('./lib/updateRestart').consumeMarker(app.getPath('userData')) : null;
  if (_idleRestart) console.log(`[updater] back from an idle update restart (main window was ${_idleRestart.mainVisible ? 'showing' : 'hidden'})`);
  const isLoginLaunch = app.isPackaged && (
    (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin) ||
    process.argv.includes('--hidden')
  );
  const _quietAfterUpdate = _idleRestart != null && !_idleRestart.mainVisible;

  if (process.platform === "darwin" && app.dock) {
    if (typeof app.setActivationPolicy === 'function') app.setActivationPolicy('regular');
    console.log('[winmgr] boot: dock icon + regular policy asserted (activation-free)');
    const _dockIconPath = brand.appImage(path.join(__dirname, "assets", "icons", "dock-icon.png"));
    try {
      if (_dockIconPath) app.dock.setIcon(_dockIconPath);
    } catch (e) {
      console.warn('[dock] Failed to set icon:', e.message);
    }
    app.setAboutPanelOptions({
      applicationName: brand.text("QuickMind"),
      applicationVersion: app.getVersion(),
      iconPath: _dockIconPath,
    });
    setInterval(() => { try { windowManager.ensureDockIcon(); } catch {} }, 5000);
  }

  if (!brand.isEnterprise()) {
    try { require('./lib/extensionBridge').init(); } catch (e) { console.warn('[ext] bridge init failed:', e.message); }
  }

  if (process.platform === "darwin") {
    const { Menu } = require("electron");
    const macMenu = Menu.buildFromTemplate([
      {
        label: brand.text("QuickMind"),
        submenu: [
          { role: "about" },
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
      {
        label: "Window",
        submenu: [
          { role: "minimize" },
          { role: "zoom" },
          { type: "separator" },
          { role: "front" },
        ],
      },
    ]);
    Menu.setApplicationMenu(macMenu);
  }

  if (process.platform === 'darwin') {
    const { session, desktopCapturer } = require('electron');
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
      if (permission === 'media') return callback(true);
      callback(false);
    });
    session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
      if (permission === 'media') return true;
      return false;
    });

    try {
      session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
        try {
          const sources = await desktopCapturer.getSources({ types: ['screen'] });
          if (sources.length > 0) {
            callback({ video: sources[0], audio: 'loopback' });
          } else {
            callback({});
          }
        } catch {
          callback({});
        }
      }, { useSystemPicker: false });
    } catch (e) {
      console.warn('[meeting] setDisplayMediaRequestHandler not available:', e.message);
    }
  }

  try {
    require('./lib/deepgramStream').setKeyProvider(() => getDeepgramToken());
  } catch (e) {
    console.warn('[deepgram] Failed to register key provider:', e.message);
  }

  const storedIdToken = secureGetToken(store, "authIdToken");
  if (storedIdToken) {
    setAuthToken(storedIdToken);
  }
  const storedRefreshToken = secureGetToken(store, "authRefreshToken");
  if (storedRefreshToken) {
    setRefreshToken(storedRefreshToken);
  }
  const { safeStorage } = require('electron');
  const _enc = (v) => (safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(v).toString('base64') : v);
  setOnTokenRefreshed((newIdToken, newRefreshToken) => {
    if (authRemember.forgotten()) return;
    store.set("authIdToken", _enc(newIdToken));
    store.set("authToken", _enc(newIdToken));
    if (newRefreshToken) store.set("authRefreshToken", _enc(newRefreshToken));
  });

  const savedActiveId = store.get("activeConversationId");
  if (savedActiveId) {
    const convos = store.get("importedConversations", []);
    const found = convos.find(c => c.id === savedActiveId);
    if (found) {
      state.lastConversation = found.messages.map(m => ({ role: m.role, content: m.content }));
      state.lastImportedConversationMeta = { id: found.id, title: found.title, source: found.source };
    } else {
      store.delete("activeConversationId");
    }
  }

  let _onboardingFnSlots = [];
  let _onboardingFnOff = null;
  state.registerOnboardingHotkeys = () => {
    if (!state.isOnboarding()) return;
    try {
      const accelFor = (raw) => {
        const s = shortcuts.normalizeShortcutTypo(raw);
        const p = shortcuts.parseHotkeyStr(s);
        return p && p.solo ? '' : shortcuts.toElectronAccelerator(s);
      };
      const cmdRaw  = shortcuts.usableHotkey(store.get('shortcut'), 'main');
      const dictRaw = shortcuts.usableHotkey(store.get('dictationShortcut'), 'dictation');
      const cmd  = accelFor(cmdRaw);
      const dict = accelFor(dictRaw);
      const send = (which, channel = 'onboarding:hotkey') => {
        const w = state.onboardingWindow;
        if (w && !w.isDestroyed()) { try { w.webContents.send(channel, which); } catch {} }
      };
      const isFn = (raw) => { const p = shortcuts.parseHotkeyStr(raw); return !!(p && p.fn); };
      _onboardingFnSlots = [['command', cmdRaw], ['dictation', dictRaw]].filter(([, raw]) => isFn(raw)).map(([w]) => w);
      try {
        const fnKey = require('./lib/fnKey');
        if (_onboardingFnSlots.length && !_onboardingFnOff) {
          _onboardingFnOff = fnKey.onChange(({ down }) => {
            if (!state.isOnboarding() || state.shortcutCaptureActive) return;
            for (const which of _onboardingFnSlots) send(which, down ? 'onboarding:hotkey' : 'onboarding:hotkey-up');
          });
        }
        fnKey.want('onboarding', _onboardingFnSlots.length > 0);
      } catch (e) { console.warn(`[onboarding] Fn watch: ${e && e.message}`); }
      const reg = (accel, which) => {
        if (!accel) return false;
        try { globalShortcut.unregister(accel); } catch {}
        let ok = false;
        try { ok = globalShortcut.register(accel, () => send(which)); } catch (e) { console.warn(`[onboarding] register '${accel}' threw: ${e.message}`); }
        console.log(`[onboarding] ${which} hotkey '${accel}' globalShortcut.register → ${ok}`);
        return ok;
      };
      reg(cmd, 'command');
      if (dict && dict !== cmd) reg(dict, 'dictation');
    } catch (e) { console.warn('[onboarding] hotkey forward register failed:', e.message); }
  };
  state.endOnboardingHotkeys = () => {
    _onboardingFnSlots = [];
    if (_onboardingFnOff) { try { _onboardingFnOff(); } catch { } _onboardingFnOff = null; }
    try { require('./lib/fnKey').want('onboarding', false); } catch { }
  };

  const hasAuthUser = !!store.get("authUser");
  let _openedTheApp = false;
  if (hasAuthUser && (store.get("onboardingInProgress") || store.get("permissionsStepPending"))) {
    windowManager.createOnboardingWindow(store);
    state.registerOnboardingHotkeys();
    if (state.onboardingWindow) state.onboardingWindow.on('focus', () => state.registerOnboardingHotkeys());
  } else if (hasAuthUser && await authApi.checkExistingSessionMfa()) {
    _breadcrumb("existing session owes a second step — opening the code screen");
    windowManager.createOnboardingWindow(store);
    state.registerOnboardingHotkeys();
    if (state.onboardingWindow) state.onboardingWindow.on('focus', () => state.registerOnboardingHotkeys());
  } else if (hasAuthUser) {
    if (!store.get("onboardingComplete")) store.set("onboardingComplete", true);
    windowManager.createOverlayWindow(store);
    _openedTheApp = true;
    if (process.platform === 'darwin') startMacContextWatchers();
    if ((isLoginLaunch || _quietAfterUpdate) && state.mainWindow) {
      setTimeout(() => {
        try { if (state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.minimize(); } catch {}
      }, 3500);
    }
    windowManager.createTray(store);
    shortcuts.registerShortcut(store, clipboardAndCapture);
  } else if (!isLoginLaunch) {
    windowManager.createOnboardingWindow(store);
    state.registerOnboardingHotkeys();
    if (state.onboardingWindow) state.onboardingWindow.on('focus', () => state.registerOnboardingHotkeys());
  }
  try { require('./lib/trayController').initDock(store); } catch (e) { console.warn('[dock] menu failed:', e.message); }


  const _startInputHook = () => {
    if (state.uiohookStarted) return;
    const _accGranted = process.platform !== 'darwin' ||
      require('electron').systemPreferences.isTrustedAccessibilityClient(false);
    if (_accGranted) {
      try {
        _breadcrumb("uIOhook.start() — installing low-level input hook");
        uIOhook.start();
        state.uiohookStarted = true;
        _breadcrumb("uIOhook.start() OK");
        console.log('[uiohook] started (deferred)');
      } catch (e) {
        console.warn('[uiohook] Failed to start:', e.message);
      }
    } else {
      console.log('[uiohook] Skipped — Accessibility permission not yet granted. Will activate after restart.');
    }
  };
  if (_openedTheApp) setTimeout(_startInputHook, 5000);
  state.startInputHook = _startInputHook;

  if (_openedTheApp) {
    const { startAppTracking } = require('./lib/focusTracker');
    setTimeout(() => { try { startAppTracking(); } catch (e) { console.warn('[appTracker] start failed:', e.message); } }, 3000);
  }

  const authUser = store.get("authUser", null);
  if (authUser?.sub) {
    companyPolicy.refresh({ force: true, reason: 'startup' });
    companyPolicy.startPolling();
    runMigrations().then(async () => {
      try {
        const userId = await upsertUser(authUser.sub, authUser.email, authUser.name);
        if (userId) store.set("dbUserId", userId);
        else store.delete("dbUserId");
        const cloudSettings = await loadUserSettings(userId);
        applyUserSettingsBound(cloudSettings);
        const cloud = await fetchConversations(userId);
        const local = store.get("chatHistory", []);
        const merged = require('./lib/historyMerge').mergeCloudHistory(cloud, local);
        store.set("chatHistory", merged);
        console.log(`[SYNC] Startup: merged ${cloud.length} cloud + ${local.length} local -> ${merged.length} after dedup`);
      } catch (e) {
        console.error('[SYNC] Startup sync error:', e.message);
      }
    }).catch(e => console.error('[DB] Migration error:', e.message));
  }

  const isLoggedIn = !!store.get("authUser");
  if (isLoggedIn) {
    setTimeout(() => windowManager.createPillWindow(store), 500);
    if (store.get("stripAlwaysShow", false)) {
      setTimeout(() => windowManager.expandStrip(store, { screenContext: "", mode: "command", noMorph: true, by: "person" }), 900);
    }
    setTimeout(() => {
      try {
        const { pool } = require('./lib/deepgramStream');
        const dictWords = (store.get('dictionary', []) || []).map(d => `${d.word || d}:2`);
        pool.prewarm({ keywords: dictWords });
      } catch {}
    }, 2000);
  }

  setInterval(() => {
    try {
      const pidNames = {};
      const label = (win, name) => {
        try { if (win && !win.isDestroyed()) pidNames[win.webContents.getOSProcessId()] = name; } catch {}
      };
      label(state.mainWindow, 'overlay');
      label(state.miniStripWindow, 'pill/strip');
      label(state.onboardingWindow, 'onboarding');
      let totCpu = 0, totMem = 0;
      const parts = app.getAppMetrics().map((m) => {
        const cpu = m.cpu?.percentCPUUsage || 0;
        const mem = Math.round((m.memory?.workingSetSize || 0) / 1024);
        totCpu += cpu; totMem += mem;
        const name = pidNames[m.pid] || m.serviceName || m.type;
        return `${name}=${cpu.toFixed(1)}%/${mem}MB`;
      });
      console.log(`[perf] total=${totCpu.toFixed(1)}%/${totMem}MB | ${parts.join(' ')}`);
    } catch { }
  }, 5 * 60 * 1000);

} catch (e) {
  console.error('[whenReady] Fatal startup error:', e);
}
});

app.on("window-all-closed", () => {
  _breadcrumb(`window-all-closed (platform=${process.platform})${process.platform !== "darwin" ? " → app.quit()" : " → staying alive"}`);
  if (process.platform !== "darwin") app.quit();
});

app.on("quit", (_e, code) => {
  _breadcrumb(`app 'quit' (exitCode=${code})`);
  try { require("./lib/crashLog").markCleanShutdown(); } catch {}
});

app.on("online", () => {
  flushQueue().catch(() => {});
});

let _quitFlushDone = false;
app.on("before-quit", (e) => {
  _breadcrumb("before-quit (isQuitting=true)");
  state.isQuitting = true;
  if (_quitFlushDone) return;
  const wins = [state.mainWindow, state.miniStripWindow].filter((w) => w && !w.isDestroyed());
  if (!wins.length) return;
  e.preventDefault();
  _quitFlushDone = true;
  require("./lib/notesFlush").flushNotesInWindows(wins, { timeoutMs: 1500 })
    .catch(() => {})
    .then(() => { _breadcrumb("before-quit: notes flushed — quitting"); app.quit(); });
});
app.on("will-quit", () => {
  _breadcrumb("will-quit (cleaning up)");
  try { if (authRemember.onQuit(store)) console.log('[auth] "Remember me" was off — this session is forgotten on quit'); } catch { }
  globalShortcut.unregisterAll();
  if (state.uiohookStarted) uIOhook.stop();
  try { require('./lib/deepgramStream').pool.destroy(); } catch {}
});

let _lastSettingsResync = 0;
async function _resyncSettingsFromCloud(reason) {
  const userId = store.get('dbUserId');
  if (!userId) return;
  const now = Date.now();
  if (now - _lastSettingsResync < 5 * 60_000) return;
  _lastSettingsResync = now;
  try {
    const cloudSettings = await loadUserSettings(userId);
    applyUserSettingsBound(cloudSettings);
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.mainWindow.webContents.send('settings-updated');
    }
    console.log(`[SYNC] Re-pulled settings from cloud (${reason})`);
  } catch (e) { console.warn('[SYNC] settings resync failed:', e.message); }
}
app.on('browser-window-focus', () => {
  _resyncSettingsFromCloud('window-focus');
  companyPolicy.refresh({ reason: 'window focus' });
});

app.on("activate", () => {
  if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
  try {
    const dot = state.magicDotWindow;
    const dotVisible = !!(dot && !dot.isDestroyed() && dot.isVisible());
    if (quickDotOwnsReopen({ dotVisible, dotClosedAt: state.magicDotClosedAt, now: Date.now() })) {
      console.log(dotVisible
        ? '[winmgr] activate: QuickDot is up — not restoring the main window'
        : `[winmgr] activate: QuickDot closed ${Date.now() - state.magicDotClosedAt}ms ago — not restoring the main window`);
      return;
    }
  } catch {}
  if (state.mainWindow.isMinimized()) {
    console.log('[winmgr] activate: restore-minimized');
    windowManager.activateMainWindow();
    return;
  }
  if (!state.mainWindow.isVisible()) {
    console.log('[winmgr] activate: show-hidden');
    windowManager.activateMainWindow();
    return;
  }
  console.log(`[winmgr] activate: visible-noop focused=${state.mainWindow.isFocused()}`);
});
