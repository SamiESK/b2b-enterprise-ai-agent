const _path = require("path");
// process.resourcesPath → real Resources/ folder (outside asar) when packaged.
// In dev, __dirname is desktop/ so ../env is the project root.
const _envPath = process.resourcesPath && require("fs").existsSync(_path.join(process.resourcesPath, ".env"))
  ? _path.join(process.resourcesPath, ".env")
  : _path.join(__dirname, "..", ".env");
require("dotenv").config({ path: _envPath });

// Name the app "QuickMind" (app menu, About panel, and — in the packaged .dmg —
// the Dock tooltip / CFBundleName). Must run before app 'ready' and before any
// getPath('userData'). NOTE: in an UNPACKAGED dev run the Dock TOOLTIP is derived
// from the Electron.app bundle and may still read "Electron" — that's cosmetic and
// is already correct ("QuickMind") in the built .dmg.
try {
  const _app = require("electron").app;
  // A company's own app (ADR 0037) carries the company's name instead — menu
  // bar, About, Dock tooltip — and so its own data folder: on a computer that
  // also has QuickMind, the two never share a session or settings. A generic
  // enterprise build (QM_EDITION=enterprise, no company yet) keeps the name it
  // was built with until a license key is typed.
  const _ed = require("./lib/edition").detect();
  _app.setName(_ed.company ? _ed.company.name : (_ed.enterprise ? _app.getName() : "QuickMind"));
  // Dev only: keep the existing lowercase 'quickmind' userData dir so renaming the
  // app doesn't orphan an already-signed-in dev session. Packaged keeps 'QuickMind'.
  if (!_app.isPackaged) {
    const _dir = _ed.company ? `quickmind-company-${_ed.company.id.slice(0, 8)}` : (_ed.enterprise ? "quickmind-enterprise" : "quickmind");
    try { _app.setPath("userData", _path.join(_app.getPath("appData"), _dir)); } catch {}
  }
} catch {}

// First line of every launch: WHICH build is this? Packaged builds carry
// BUILD_COMMIT (stamped by make-client-env); dev runs read git HEAD directly —
// "commit=dev" alone made it impossible to tell whether a source checkout
// actually contained a just-pushed fix.
console.log(`[build] commit=${process.env.BUILD_COMMIT || (() => {
  try { return require('child_process').execSync('git rev-parse --short HEAD', { cwd: __dirname, encoding: 'utf8' }).trim() + ' (dev)'; }
  catch { return 'dev'; }
})()}`);

// ── Production log file — captures stdout/stderr for crash diagnostics ────────
// SYNCHRONOUS appends (not a write stream): a hard crash can't lose a buffered
// tail, and these lines never race/reorder with the synchronous breadcrumbs in
// lib/crashLog.js (which append to the same file). The old write-stream approach
// could drop or reorder lines — including the top-of-launch breadcrumbs.
if (require("electron").app.isPackaged) {
  const _fs = require("fs");
  const _logDir = _path.join(require("electron").app.getPath("userData"));
  const _logFile = _path.join(_logDir, "quickmind.log");
  // Keep only last 500KB to avoid unbounded growth
  try { if (_fs.existsSync(_logFile) && _fs.statSync(_logFile).size > 500_000) _fs.writeFileSync(_logFile, ''); } catch {}
  const _appendLog = (chunk) => { try { _fs.appendFileSync(_logFile, chunk); } catch {} };
  const _origOut = process.stdout.write.bind(process.stdout);
  const _origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk, ...args) => { _appendLog(chunk); return _origOut(chunk, ...args); };
  process.stderr.write = (chunk, ...args) => { _appendLog(chunk); return _origErr(chunk, ...args); };
  _appendLog(`\n\n=== QuickMind launched ${new Date().toISOString()} ===\n`);
}

// ── Timestamped console ───────────────────────────────────────────────────────
// Prefix every main-process log line with an ISO timestamp so desktop logs align
// with the server's "[ISO] …" format and can be correlated in the same stream
// (terminal in dev, quickmind.log when packaged). Also preserves the existing
// filter for harmless Chromium "Autofill." DevTools protocol errors.
for (const _method of ['log', 'info', 'warn', 'error', 'debug']) {
  const _orig = console[_method].bind(console);
  console[_method] = (...args) => {
    if (_method === 'error' && typeof args[0] === 'string' && args[0].includes('Autofill.')) return;
    _orig(`[${new Date().toISOString()}]`, ...args);
  };
}

// ── Native crash capture ──────────────────────────────────────────────────────
// uncaughtException/unhandledRejection only catch JS errors. A native FFI crash
// (koffi / uiohook-napi) or a child-process death kills the process with NO JS
// log — which is why first-launch crashes leave the log empty. crashReporter
// writes a minidump for native crashes; _syncCrashLog appends directly to the log
// file (the async stream can lose its buffer when the process dies); and on the
// next launch we surface any dumps written since last run.
const { syncLog: _syncCrashLog, breadcrumb: _breadcrumb } = require("./lib/crashLog");
_breadcrumb("main.js loaded — pre-app init"); // first line of every packaged launch
// Crashpad (crashReporter) installs a top-level exception handler. On machines
// where its handler can't write (EDR-blocked), it SWALLOWS the crash so neither
// a Crashpad dump NOR a Windows WER LocalDump is produced — which is exactly what
// we saw (both folders empty despite an Application Error event). Make Crashpad
// opt-in (QM_CRASHREPORTER=1) so by default the native crash flows to Windows WER,
// which — with HKCU\...\LocalDumps\QuickMind.exe armed — writes a full minidump
// to C:\QuickMindDumps with the exact faulting stack.
if (process.env.QM_CRASHREPORTER === "1") {
  try {
    const { crashReporter } = require("electron");
    crashReporter.start({ productName: "QuickMind", companyName: "QuickMind", uploadToServer: false, compress: true });
  } catch (e) { /* best effort */ }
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
  // Only surface dumps when some actually exist — no per-launch noise otherwise.
  if (_dumps.length) {
    const line = `[crash] ${_dumps.length} native crash dump(s) on disk. Most recent: ${_dumps.slice(0, 3).map((d) => `${new Date(d.t).toISOString()} ${d.p}`).join(" | ")}`;
    console.error(line);
    _syncCrashLog(line);
  }
} catch {}

// ── Global error guards — prevent unhandled rejections/exceptions from silently
//    killing the process (and making the macOS dock icon vanish).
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


// Allow text-to-speech (and any audio) to play without a fresh user gesture.
// Electron's default autoplay policy blocks Audio.play() after an async gap
// (e.g. our TTS fetch) and for AI Voice mode auto-speak — must be set before ready.
try { app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required'); } catch {}

// ── Renderer diagnostics ──────────────────────────────────────────────────────
// Crash/preload/unresponsive events are ALWAYS captured — they're cheap and are
// the only way to diagnose a window that goes black or vanishes.
//
// Set QM_DEVTOOLS=1 (or pass --devtools) to additionally:
//   • forward every renderer console.* line into the main-process log stream
//     (terminal in dev; quickmind.log when packaged), and
//   • auto-open detached DevTools on each window.
//
// Renderer logs normally only live in each window's own DevTools console, so
// without this flag they never reach the terminal or the log file.
const QM_DEVTOOLS = process.env.QM_DEVTOOLS === "1" || process.argv.includes("--devtools");
// Electron console-message levels ('debug'|'info'|'warning'|'error', a string
// since Electron 35; they were the numbers 0-3) to our log tags.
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

// A utility/GPU/renderer child process dying (e.g. the audio service or GPU
// process during the first dictation) is a common "no JS log" crash cause.
app.on("child-process-gone", (_e, details) => {
  const line = `[child-process-gone] type=${details.type} reason=${details.reason} exitCode=${details.exitCode} name=${details.name || ""}`;
  console.error(line);
  _syncCrashLog(line);
});

app.on("web-contents-created", (_event, contents) => {
  // Always-on crash diagnostics.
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

  // Forward renderer console.* into the main log stream.
  contents.on("console-message", ({ level, message, lineNumber: line, sourceId }) => {
    const tag = _RENDERER_LEVELS[level] || "log";
    const src = sourceId ? `${String(sourceId).split(/[\\/]/).pop()}:${line}` : "";
    console.log(`[renderer:${tag}] ${_winLabel(contents)} ${message}${src ? `  (${src})` : ""}`);
  });

  // Auto-open DevTools once the window has content. Detached + non-activating so
  // it doesn't steal focus from the acrylic windows or collapse the pill/strip.
  contents.once("did-finish-load", () => {
    try { contents.openDevTools({ mode: "detach", activate: false }); } catch {}
  });
});
const { detectAndParse } = require("./conversationParser");
// Packaged: server/apiClient.js ships inside the asar at <app>/server/ → same
// __dirname/server (require reads from asar transparently).
// Dev: server is at ../server relative to desktop/.
const serverPath = app.isPackaged
  ? path.join(__dirname, "server")
  : path.join(__dirname, "..", "server");
// All AI calls route through the QuickMind API — no local API keys needed.
const { streamAICommand: _streamAICommandRaw, streamQuickDot: _streamQuickDotRaw, checkHealth, transcribeAudioViaAPI: _transcribeRaw, synthesizeSpeechViaAPI: _synthesizeRaw, chatViaAPI: _chatViaAPIRaw, logDictationPairViaAPI, summarizeMeeting: _summarizeMeetingRaw, resummarizeMeeting: _resummarizeMeetingRaw, getMeetings, getDailyBrief, liveNotes } = require(path.join(serverPath, "apiClient"));
// The name and logo this app shows (ADR 0037): QuickMind's, or a company's.
// Read before any window exists: every page asks for it synchronously as it
// loads (brand-preload.js), and every request then names the company.
const brand = require("./lib/brand");
try {
  brand.init(app, { setCompanyId: require(path.join(serverPath, "apiClient")).setCompanyId });
  // In a company's app, every request says which app it is (x-qm-app): its
  // admins see each person's version in their activity console (ADR 0037
  // addendum 2026-11-06). QuickMind's own app sends nothing new.
  if (brand.isEnterprise()) require(path.join(serverPath, "apiClient")).setClientInfo({ version: app.getVersion(), platform: process.platform });
  brand.registerIpc(ipcMain);
  if (brand.isEnterprise()) console.log(`[brand] company app: ${brand.get().name || "(not activated yet)"}`);
} catch (e) { console.warn("[brand] init failed:", e.message); }
// Every AI request is counted while it runs, so a downloaded update never
// restarts the app under a command, a QuickDot answer or a chat
// (lib/updateRestart.js). Wrapped HERE, once: every surface gets these three
// from main.js, none requires them from apiClient on its own.
const { trackGenerator: _trackGen, trackAsync: _trackAsync } = require("./lib/updateRestart");
const streamAICommand = _trackGen("a command", _streamAICommandRaw);
const streamQuickDot = _trackGen("a QuickDot answer", _streamQuickDotRaw);
const chatViaAPI = _trackAsync("a chat request", _chatViaAPIRaw);
const transcribeAudioViaAPI = _trackAsync("a transcription", _transcribeRaw);
const synthesizeSpeechViaAPI = _trackAsync("speech playback", _synthesizeRaw);
const summarizeMeeting = _trackAsync("a meeting write-up", _summarizeMeetingRaw);
const resummarizeMeeting = _trackAsync("a meeting write-up", _resummarizeMeetingRaw);
// Live meeting chat runs through the FULL AI pipeline (streamAICommand → /command):
// semantic memory recall, integrations, meeting records — just like the strip /
// overlay AI, minus screen context. (Not the lean /chat path, which has no memory.)
const _liveChat = streamAICommand;
const { uIOhook } = require("uiohook-napi");
const conversationMatcher = require("./conversationMatcher");
const { upsertUser, saveConversation, deleteConversation, clearConversations, fetchConversations, syncLocalToCloud, saveUserSettings, loadUserSettings, mergeUserSettings, runMigrations, setAuthToken, setRefreshToken, setOnTokenRefreshed, getDeepgramToken, warmDictation, flushQueue, submitTicket, getTickets, getSubscription, getActiveConversation, startNewConversation, setActiveConversation, clearActiveConversation, getMemories, deleteMemoryEntry, updateMemoryEntry, clearMemories, clearSnippets, clearDictionary, clearNotes, clearMeetings, getMemoryGraph, extractMemoriesFromImport, getSnippets, addSnippet, deleteSnippet, getDictionary, addDictionaryWord, deleteDictionaryWord, getNotes, createNote, updateNote, deleteNote, getQuickDotPromptsAPI, saveQuickDotPromptAPI, deleteQuickDotPromptAPI, resetQuickDotPromptsAPI, getIntegrations, getIntegrationAuthUrl, disconnectIntegration, executeIntegrationAction: _executeIntegrationActionRaw, listMcpServers, removeMcpServer, refreshMcpServerTools, executeMcpToolCall: _executeMcpToolCallRaw, getReminders, createReminder, getDueReminders, dismissReminder, markReminderRead, markAllRemindersRead, archiveAllReminders, fireReminder, deleteReminder, clearReminders } = require(path.join(serverPath, "apiClient"));
// An action the user confirmed (send an email, an MCP tool) is counted while it
// runs too: an update restart must not land between "Send" and "sent".
const executeIntegrationAction = _trackAsync("an app action", _executeIntegrationActionRaw);
const executeMcpToolCall = _trackAsync("an app action", _executeMcpToolCallRaw);

// Required HERE, not at the `const shortcuts` line further down: the store's
// defaults below read the two shipped hotkeys from it, and that object literal
// is evaluated long before this file's other requires run.
const _shortcutDefaults = require('./lib/shortcuts');

const store = new Store({
  defaults: {
    userName: "",
    useCases: [],
    onboardingComplete: false,
    alwaysOnTop: false,
    opacity: 1.0,
    windowBounds: null,   // persisted {x,y,width,height} — null = use default centered position
    startMinimized: false,
    // One definition, in lib/shortcuts.js — these used to be platform ternaries
    // here AND separate literals in three other files, which drifted.
    shortcut: _shortcutDefaults.DEFAULT_MAIN_SHORTCUT,
    dictationShortcut: _shortcutDefaults.DEFAULT_DICTATION_SHORTCUT,
    vadSilenceMs: 2500,
    vadMaxSeconds: 12,
    floatingBtnEnabled: true,
    chatHistory: [],          // [{id, timestamp, title, sourceText, messageCount, messages}]
    // Mini strip settings — stored here so all windows share them
    theme:             "dark",
    importedConversations: [],    // [{id, title, source, date, messageCount, messages}]
    deletedConversationIds: [],   // permanent blacklist — prevents re-import on sync
    stripAlwaysShow:   false,
    stripAutoDismiss:  true,
    stripDismissDelay: 5,
    stripAutoReplace:  false,
    stripAutoCopy:     false,
    stripOpacity:      100,
    stripChips: ["Summarize","Explain","Rewrite professionally","Fix grammar","Make it shorter","Draft a reply"],
    // QuickMind Assistant (ADR 0025): off until the user turns it on here.
    assistantEnabled: false,
    assistantSpeakQuestions: true,
    assistantMicAnswers: true,
  },
});

// "Remember me" (lib/authRemember.js) keeps the store, so the restart paths
// (an update, Quit & Reopen) can keep a this-run-only session across them.
const authRemember = require('./lib/authRemember');
authRemember.init(store);

// What a company's admins decide for everyone (lib/companyPolicy.js, ADR 0037
// addendum 2026-11-06): screen context, MagicDot and running apps. Before any
// window and before the settings and picker IPC, so a lock holds from the
// first moment. QuickMind's own app: inert.
const companyPolicy = require('./lib/companyPolicy');
companyPolicy.init({ store, isEnterprise: () => brand.isEnterprise(), signedIn: () => !!store.get('authUser') });
companyPolicy.setFetcher(() => require(path.join(serverPath, 'apiClient')).enterprisePolicies());

// Initialize conversation matcher — routes AI calls through the QuickMind API (no local keys needed).
conversationMatcher.init({ chatCompletionWithMessages: chatViaAPI, store });

// ── Lib modules ─────────────────────────────────────────────────────────────
const state = require('./lib/appState');
const windowManager = require('./lib/windowManager');
const { quickDotOwnsReopen } = require('./lib/quickDotReopen');
// The composition-backdrop shim (native/qm-backdrop behind its choke point).
// Safe on every platform — it no-ops when the addon is absent, which is the
// normal case off Windows.
const backdrop = require('./lib/backdrop');
// Apply the native-glass kill switch before any window is created. The custom
// Win32/koffi acrylic path crashed (ntdll 0xc0000005) on some Win11 24H2 boxes;
// users can disable it from the tray (persisted in 'disableNativeGlass').
//
// One-time reset: that crash was root-caused and fixed (koffi EnumWindows →
// GetWindow walk), so any 'disableNativeGlass' left over from the crash
// investigation is stale and just leaves the window solid black. Clear it once
// (tracked by 'glassResetV1') to bring the acrylic back, while keeping the tray
// toggle functional for anyone who genuinely wants glass off afterwards.
try {
  if (!store.get('glassResetV1', false)) {
    store.set('disableNativeGlass', false);
    store.set('glassResetV1', true);
  }
  windowManager.setGlassDisabled(store.get('disableNativeGlass', false));
  // THE SAME switch, forwarded to the composition backdrop from the same place.
  // Not a second toggle: one store key, two engines, and the user who turned
  // glass off must not get half of it back. Must run before any window is
  // created, i.e. right here — the backdrop is claimed at the pill window's
  // ready-to-show.
  backdrop.setDisabled(store.get('disableNativeGlass', false));
} catch {}
const shortcuts = require('./lib/shortcuts');
const { getSelectedText } = require('./lib/clipboard');
const { captureScreenContextFromActiveWindow } = require('./lib/screenCapture');

// ── IPC modules ──────────────────────────────────────────────────────────────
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
// A company's own app has no meetings (lib/companyFeatures.js, ADR 0037
// addendum 2026-11-08): it never loads the recorder, only ipc/meetingOff.js,
// which answers the pages' questions with "no meetings".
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

// Shared clipboard+capture object passed to modules that register shortcuts
const clipboardAndCapture = { getSelectedText, captureScreenContextFromActiveWindow };

// ── Settings helpers (exported from settings IPC module) ─────────────────────
const { resetUserSettings, collectUserSettings, applyUserSettings } = ipcSettings;

const resetUserSettingsBound    = (s = store) => resetUserSettings(s);
const collectUserSettingsBound  = (s = store) => collectUserSettings(s);
const applyUserSettingsBound    = (settings)  => applyUserSettings(store, settings, { windowManager, shortcuts, clipboardAndCapture });

// ── App identity ──────────────────────────────────────────────────────────────
// MUST match build.appId (com.quickmind.app): the installer registers the
// Start-menu shortcut under that AppUserModelID, and the Windows taskbar
// resolves the app icon through it. A mismatched ID orphans the windows from
// the shortcut, so any taskbar rebuild (display unplug, explorer restart)
// falls back to the EXE's icon — which in a dev run is the Electron logo.
// A company's own build has its own (scripts/company-build.js, ADR 0037);
// a mismatch there would also keep its notifications from showing.
if (process.platform === 'win32') app.setAppUserModelId(require('./lib/edition').appUserModelId());

// ── Single instance lock (required for protocol callbacks on Windows + macOS dev) ──
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Exit HARD (app.exit, not app.quit). The second instance is usually the short-
  // lived process Windows spawns for a quickmind:// OAuth callback — the primary
  // instance already received its argv via the 'second-instance' event. app.quit()
  // is async, so the rest of startup kept running and briefly created a window,
  // which looked like the app closing and relaunching on Google sign-in. app.exit
  // terminates immediately: no window, no flash.
  _breadcrumb("single-instance lock not acquired → app.exit(0) (another instance running)");
  app.exit(0);
}

// ── quickmind:// protocol registration ──────────────────────────────────────
//
// Dev mode: Electron runs as the `electron` binary, so we must pass the app path
// explicitly so macOS registers `quickmind://` against this specific project.
//
// ── WHY THE DEV LEG CAN BE TURNED OFF ────────────────────────────────────────
// Registration is LAST WRITER WINS, per user, and it persists after the process
// exits. So `npm start` takes the handler away from the installed app and keeps
// it — on Windows the key ends up reading
//
//   "…\node_modules\electron\dist\electron.exe" "…\desktop" "%1"
//
// and every quickmind:// link from then on opens the dev binary. The browser
// names the handler from that exe's own metadata, so the consent prompt says
// "Electron" rather than "QuickMind". Nothing about the packaged build is
// wrong — packaged, `process.defaultApp` is false, the else-branch registers
// the installed QuickMind.exe, and the prompt reads correctly.
//
// This only started to matter when the landing page grew an "Open QuickMind"
// button (server/authPages.js): quickmind:// went from a fallback nobody saw to
// something a user clicks, so the name attached to it became visible.
//
// Set QM_NO_PROTOCOL_REGISTER=1 in the repo-root .env and a dev run leaves the
// registration alone. The trade, stated: quickmind:// links then open whatever
// IS registered — usually the installed app, not the one you are debugging.
// Off by default because that surprise is worse than a wrong name in a prompt
// unless you have specifically chosen it.
// A company's own app (ADR 0037) takes no quickmind:// links: it signs in by
// code, never through a browser, and on a computer that also has QuickMind the
// links are QuickMind's.
if (brand.isEnterprise()) {
  console.log('[protocol] a company\'s app leaves quickmind:// to QuickMind');
} else if (process.defaultApp && process.env.QM_NO_PROTOCOL_REGISTER === '1') {
  console.log('[protocol] QM_NO_PROTOCOL_REGISTER=1 — leaving quickmind:// registered to whatever owns it');
} else if (process.defaultApp && process.argv.length >= 2) {
  app.setAsDefaultProtocolClient("quickmind", process.execPath, [path.resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient("quickmind");
}

// ── Register all IPC handlers ────────────────────────────────────────────────

// conversations.register returns { saveToChatHistory } — needed by pill and strip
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
  // The whole module, for USER_SETTINGS_DEFAULTS — onboarding needs to tell a
  // hotkey the user CHOSE from one it merely left at the prefilled default.
  settingsModule: ipcSettings,
  serverPath,
  clipboardAndCapture,
});

ipcFiles.register({});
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
// The returned `deleteEntry` is the auto-learn Undo's deleter — same function
// the settings page's delete runs, so the tombstone rule cannot drift.
const _dictionaryOps = ipcDictionary.register({ store, getDictionary, addDictionaryWord, deleteDictionaryWord });
state.deleteDictionaryEntry = _dictionaryOps.deleteEntry;
state.noteDictionaryWordAdded = _dictionaryOps.noteAdded;
// A chat added a word on the server ([DICT_ADD] → SSE `dictionary_added`).
state.applyDictionaryServerAdd = (entry) => {
  const e = _dictionaryOps.noteServerAdded(entry);
  if (e) { try { if (state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.webContents.send('dictionary-changed'); } catch {} }
  return e;
};
// …and `addEntry` is the right-click menu's "Add to Dictionary" — the same
// function the settings page's add runs (lib/windowManager.js attachContextMenu).
state.addDictionaryEntry = _dictionaryOps.addEntry;
ipcNotes.register({ store, getNotes, createNote, updateNote, deleteNote, streamQuickDot });

ipcIntegrations.register({ getIntegrations, getIntegrationAuthUrl, disconnectIntegration, executeIntegrationAction, connectIntegrationAppBound: authApi && authApi.connectIntegrationAppBound });
ipcMcp.register({ listMcpServers, removeMcpServer, refreshMcpServerTools, executeMcpToolCall, connectMcpServerAppBound: authApi && authApi.connectMcpServerAppBound });
// QuickMind in other AI apps (ADR 0014): Add to Claude / Cursor, and the loopback bridge their tool calls reach.
try { require('./ipc/aiApps').register({ api: require(path.join(serverPath, 'apiClient')) }); } catch (e) { console.warn('[ai-apps] register failed:', e.message); }
// A company's app and its organization: who I am in it, and its people (ADR 0037).
try { require('./ipc/enterprise').register({ ipcMain, api: require(path.join(serverPath, 'apiClient')), auth: authApi }); } catch (e) { console.warn('[enterprise] register failed:', e.message); }
try { require('./ipc/companyPolicy').register({ ipcMain, BrowserWindow }); } catch (e) { console.warn('[company-policy] register failed:', e.message); }
try { require('./ipc/aiKeys').register({ api: require(path.join(serverPath, 'apiClient')) }); } catch (e) { console.warn('[ai-keys] register failed:', e.message); }
// Save to Google Drive — the second button on a generated file's card, from
// either window. The renderer sends { filename, mime, base64 } or { spec }; the
// server uploads with drive.file (server/integrations/driveUpload.js).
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
// Scheduled tasks (ADR 0023): the Tasks page's bridge, and the poll that
// announces an update that landed while the app was closed or asleep.
try { require('./ipc/tasks').register({ api: require(path.join(serverPath, 'apiClient')) }); } catch (e) { console.warn('[tasks] register failed:', e.message); }
// A microphone connected: offer to use it (ipc/micWatch.js).
try { require('./ipc/micWatch').register(); } catch (e) { console.warn('[mic-watch] register failed:', e.message); }
// Updates. QuickMind's app from its own feed, as always. A company's own build
// (ADR 0037) from ITS company's folder on the update host and nothing else
// (lib/companyFeed.js): QuickMind's feed would replace it with QuickMind. A
// company build from before company feeds has none, and stays as it is.
try {
  const updates = require('./lib/companyFeed').updatesFor(brand.edition());
  brand.setUpdates(updates.enabled && brand.isEnterprise());   // the company's pages show the update controls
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

// Text-to-speech: read an AI response aloud (Deepgram Aura via the server).
// Returns { audioBase64, mime } or { error } — the renderer plays it.
ipcMain.handle('synthesize-speech', async (_e, { text } = {}) => {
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
    // err.message carries the server's "tts: <real Deepgram reason>" string.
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

// QuickMind Assistant (ADR 0025): its overlay, and the runs the command
// streams hand it. Questions it asks are spoken and answers transcribed by the
// server, metered there like any other speech.
// Looking and clicking asks the server for each next step; counted like any AI
// request, so an update restart never lands mid-run.
try {
  const agentStep = _trackAsync('an Assistant step', require(path.join(serverPath, 'apiClient')).agentStep);
  require('./ipc/assistant').register({ store, transcribeAudioViaAPI, synthesizeSpeechViaAPI, agentStep });
} catch (e) { console.warn('[assistant] register failed:', e.message); }

// Keep browser tab cache warm in background (Win32) so the picker never triggers
// UIAutomation synchronously on open — polls every 90 s, first run after 3 s.
if (process.platform === 'win32') ipcStrip.startWin32BrowserTabsPoller();

// Pre-populate macOS app icon cache + start real-time watchers (macOS only).
// The app enumeration runs AppleScript against System Events, which fires the
// one-time macOS Automation consent — so this must NEVER run before onboarding
// completes (it used to pop the consent over the signup screen). Boot starts it
// only for already-onboarded machines; complete-onboarding starts it for new
// users the moment they finish.
let _macWatchersStarted = false;
function startMacContextWatchers() {
  if (process.platform !== 'darwin' || _macWatchersStarted) return;
  _macWatchersStarted = true;
  const { warmupMacIconCache, startAllAppsWatcher, startBrowserTabsPoller } = require('./lib/focusTracker');
  // Warm the running-apps + icon cache RELIABLY. A single early attempt often
  // comes back empty — apps may still be launching, and the Automation consent
  // may still be on screen. Retry with backoff until the enumeration returns.
  // Not while a company's app lists no running apps (lib/companyPolicy.js):
  // the warm-up reads every browser's tabs, for a + menu that will not show them.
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

  // One-time browser DOM-access setup for users who onboarded BEFORE this existed
  // (new users get it in complete-onboarding). Enables Chrome's "Allow JavaScript
  // from Apple Events" so reading a background tab's page text just works.
  if (store.get('onboardingComplete') && !store.get('browserDomAccessSetup')) {
    store.set('browserDomAccessSetup', true);
    setTimeout(() => {
      try { require('./lib/macCapture').enableBrowserDomAccessMac?.(); } catch {}
    }, 3500);
  }
}
// Started at launch only when the main window opens (app ready, below), and
// otherwise by complete-onboarding. This line used to run them on
// onboardingComplete alone, a per-machine flag that outlives a sign-out: a
// signed-out launch then put macOS's "control System Events" prompt over the
// sign-up form, 0.6 s in (2026-10-23).

// ── macOS permissions ────────────────────────────────────────────────────────
// No startup permission dialogs. New users grant everything on the onboarding
// permissions screen; existing users are asked JUST-IN-TIME by the feature that
// needs the permission (mic → first dictation, meeting consents → first Record,
// Automation → first context poll after onboarding). The old launch-time
// "works best with a few permissions" dialog bombarded the signup screen with
// system prompts and was removed.

// ── App lifecycle ────────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  // A company app on an on-prem server trusts that server's own self-signed
  // certificate, and only it (ADR 0047 addendum). Before any window or
  // request. Inert when nothing is pinned (QuickMind's apps, real-cert servers).
  try { require("./lib/serverTrust").install({ app }); } catch (e) { console.warn("[serverTrust] " + e.message); }

  // Every window of a company's app shows the company's name and logo: one
  // preload for the whole session, ahead of each window's own (ADR 0037).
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
  // Product analytics (anonymous, content-free, opt-out in Settings).
  try {
    const analytics = require('./lib/analytics');
    analytics.track('app_launched');
    analytics.prefetchFlags();   // remote feature flags ready before first use
  } catch {}
try {
  _breadcrumb("app ready — entering whenReady");

  // Did the LAST session end cleanly? A dirty stamp = crash/kill/power loss —
  // the one failure mode no in-process handler can log about itself.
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
    // Arm the backdrop's crash breaker with that same verdict. The backdrop is
    // a COM/DirectComposition tree inside Electron's compositor: when that kind
    // of code goes wrong it takes the process down with an access violation
    // before any JS handler runs, so a boot loop cannot be escaped from inside
    // the session it kills. TWO consecutive dirty shutdowns (the dirtyStreak
    // crashLog now carries through the stamp file) disable it for good; one is
    // routine — a task-kill, a forced reboot, a dev hitting stop.
    try { backdrop.noteLaunchOutcome(outcome); } catch {}
    // And Liquid Glass's: automatic mode stops on this Mac after two dirty
    // sessions in a row that ran with it on (lib/liquidGlass.js).
    try { require('./lib/liquidGlass').noteLaunchOutcome(store, outcome); } catch {}
    // Same verdict clears QuickDot's macOS AX fuse: a clean previous session
    // means the AX probe did not crash, so a marker left by a graceful quit
    // (or a dev Ctrl+C) before it settled must not keep AX disabled.
    try { require('./lib/macSelection').noteLaunchOutcome(outcome); } catch {}
    // And the speaker-observation AX walk's own fuse (lib/speakerDrivers/
    // nativeMac.js — one walk for Zoom, Teams and Slack): same marker-before-
    // probe design, same false positive — a quit during the first meeting's
    // first eight walks would otherwise keep speaker naming off for the rest
    // of the build.
    try { require('./lib/speakerDrivers/nativeMac').noteLaunchOutcome(outcome); } catch {}
  } catch {}

  // "Remember me" was unticked: that session was for the last run only
  // (lib/authRemember.js). Before anything below reads the stored session.
  try { if (authRemember.atLaunch(store)) console.log('[auth] signed out — "Remember me" was off for the last session'); } catch { /* the session stands */ }

  // ONE capability line, once, at startup. This is what turns a field report of
  // "the glass looks wrong" into a known engine: which backdrop is live
  // (composition vs the koffi/WCA path), or the exact reason it is not.
  try { console.log('[backdrop] diagnostics', JSON.stringify(backdrop.diagnostics())); } catch {}

  // ── Launch at login ───────────────────────────────────────────────────────
  // Auto-enable on first packaged launch. On subsequent runs the user can
  // toggle it off from Settings. Never runs in dev (app.isPackaged = false).
  if (app.isPackaged) {
    const { setLoginItem, pruneStrayStartupShortcuts } = require('./lib/loginItem');
    // Drop any stray Startup-folder shortcut — we own launch-at-login via the
    // registry Run key, so a shortcut is always a duplicate entry.
    pruneStrayStartupShortcuts(app);
    // Seed the persisted intent from the current OS state the FIRST time this runs
    // so we never silently re-enable launch-at-login for someone who turned it off
    // (new users default ON). Then reconcile the OS to that intent under one stable
    // registry name + the current exe path — collapsing any duplicate to a single
    // canonical entry and self-healing a path stranded by an update.
    if (store.get('launchAtLogin') === undefined) {
      store.set('launchAtLogin',
        store.get('_loginItemSetOnce') ? app.getLoginItemSettings().openAtLogin : true);
    }
    setLoginItem(app, store.get('launchAtLogin', true));
    store.set('_loginItemSetOnce', true);
  }

  // macOS: "Ask QuickMind" in every app's right-click menu is a Quick Action in
  // ~/Library/Services (lib/askService.js). Written idempotently on each launch
  // so an update that changes it lands without an installer step. Dev too —
  // the URL scheme routes to whichever QuickMind is registered, and a dev
  // build wants to test this as much as a packaged one. Not in a company's own
  // app (ADR 0037): the service opens quickmind:// links, which that app
  // leaves to QuickMind, and every app's menu would say QuickMind.
  if (process.platform === 'darwin' && !brand.isEnterprise()) {
    try {
      const r = require('./lib/askService').installAskService();
      if (r.wrote) console.log(`[ask-service] wrote ${r.path}`);
    } catch (e) { console.warn('[ask-service] install failed:', e.message); }
  }

  // Detect when the OS launched us at login so we can skip showing the main window.
  // macOS: wasOpenedAtLogin is set by the OS.
  // Windows: we pass --hidden via setLoginItemSettings args above.
  // …or when an idle update restart brought us back and the main window had
  // been out of sight: come back to the tray, not in the user's face
  // (lib/updateRestart.js writes the marker just before the restart).
  const _idleRestart = app.isPackaged ? require('./lib/updateRestart').consumeMarker(app.getPath('userData')) : null;
  if (_idleRestart) console.log(`[updater] back from an idle update restart (main window was ${_idleRestart.mainVisible ? 'showing' : 'hidden'})`);
  const isLoginLaunch = app.isPackaged && (
    (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin) ||
    process.argv.includes('--hidden')
  );
  // Only ever applied to a signed-in start (below): a signed-out one must
  // show onboarding whatever the marker says, or there is no window at all.
  const _quietAfterUpdate = _idleRestart != null && !_idleRestart.mainVisible;

  // macOS: assert the dock icon so the user can click it to open the overlay.
  // The dock icon also enables Cmd-Tab switching and dock badge notifications.
  // NEVER app.dock.show() here (or anywhere): it runs an async DockShow
  // activation dance — activates com.apple.dock, TransformProcessType ~1s
  // later, re-activates the app — which collided with pill creation and the
  // overlay's first paint (the boot focus churn / buried overlay).
  // setActivationPolicy('regular') is synchronous and activation-free; on a
  // dev run the policy is already regular, so this is a documented no-op.
  if (process.platform === "darwin" && app.dock) {
    if (typeof app.setActivationPolicy === 'function') app.setActivationPolicy('regular');
    console.log('[winmgr] boot: dock icon + regular policy asserted (activation-free)');
    // The app is kept at 'regular' activation policy (so the Dock icon persists
    // even while the panel strip is the key window) by a proactive re-assert wired
    // to the strip's focus/expand/collapse-settle events — see
    // windowManager.assertRegularPolicy(). The 5s ensureDockIcon() poll below
    // stays as a backstop.
    // A company's app (ADR 0037): its own app icon (the build's tile, else its
    // logo), never QuickMind's — and none set at all rather than QuickMind's.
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
    // Re-assert dock presence every 5 s. macOS silently downgrades apps with
    // panel-type (type:'panel') overlay windows to NSApplicationActivationPolicyAccessory,
    // removing the dock icon. CRITICAL: this must be the activation-FREE
    // restore (setActivationPolicy), NOT dock.show() — dock.show() activates
    // the app, and an unguarded 5s activation loop was yanking multi-desktop
    // users back to the overlay's Space within seconds of every Space switch.
    setInterval(() => { try { windowManager.ensureDockIcon(); } catch {} }, 5000);
  }

  // QuickMind Connector bridge — local socket + native-messaging-host
  // registration for the browser extension (full-page text without AppleScript
  // or accessibility caps). Cheap and idempotent; when the extension isn't
  // installed nothing else changes. Not in a company's own app (ADR 0037): the
  // extension is QuickMind's, and its host name is QuickMind's to answer.
  if (!brand.isEnterprise()) {
    try { require('./lib/extensionBridge').init(); } catch (e) { console.warn('[ext] bridge init failed:', e.message); }
  }

  // macOS: set a native application menu so QuickMind appears in the menu bar
  // with the correct app name and standard shortcuts (Quit, Hide, etc.).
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

  // Allow renderer windows to use the microphone.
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

    // Intercept getDisplayMedia calls from renderers so meeting recording can capture
    // system audio (Zoom, Slack, etc.) via ScreenCaptureKit on macOS 13+ without
    // showing the OS source picker. audio:'loopback' captures all system output audio.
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

  // Deepgram streams directly from this process, so it needs a key. In production
  // there is no permanent key bundled — fetch a short-lived one from the server.
  // (In local dev, a DEEPGRAM_API_KEY in the environment is used directly.)
  try {
    require('./lib/deepgramStream').setKeyProvider(() => getDeepgramToken());
  } catch (e) {
    console.warn('[deepgram] Failed to register key provider:', e.message);
  }

  // Restore id_token and refresh_token into apiClient before windows load (they make API calls).
  const storedIdToken = secureGetToken(store, "authIdToken");
  if (storedIdToken) {
    setAuthToken(storedIdToken);
  }
  const storedRefreshToken = secureGetToken(store, "authRefreshToken");
  if (storedRefreshToken) {
    setRefreshToken(storedRefreshToken);
  }
  // Whenever apiClient silently refreshes the token, persist the new one
  // encrypted so the next app launch starts with a valid token (no 401 on
  // startup). ALL THREE keys: this used to write authIdToken only, so
  // `authToken` — the key everything that talks to the auth server directly
  // reads — stayed the sign-in token forever and was "expired" an hour later;
  // and the rotated refresh token was never written at all.
  const { safeStorage } = require('electron');
  const _enc = (v) => (safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(v).toString('base64') : v);
  setOnTokenRefreshed((newIdToken, newRefreshToken) => {
    // Quitting has just forgotten a this-run-only session: a refresh landing
    // now must not write it back.
    if (authRemember.forgotten()) return;
    store.set("authIdToken", _enc(newIdToken));
    store.set("authToken", _enc(newIdToken));
    if (newRefreshToken) store.set("authRefreshToken", _enc(newRefreshToken));
  });

  // Restore active conversation so mini-strip gets it on first load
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

  // ── Create windows FIRST so the dock icon has a window to anchor to and the
  //    user sees the UI before any permission dialogs or uiohook startup.
  // Onboarding hotkey forwarding: while the tour is open the real command/
  // dictation hotkeys are suppressed (so they don't fire the app). To still let
  // the user PRESS their hotkey to advance the demo, register the configured
  // accelerators via globalShortcut (reliable system-wide — survives Windows
  // eating Ctrl+Space for IME/layout switching) and forward them to the
  // onboarding window instead of running the real command. Re-invoked by
  // shortcuts.registerShortcut whenever it runs during onboarding (it does an
  // unregisterAll first), so these stay alive until onboarding completes.
  // Fn (🌐) is no accelerator, and no page sees it: lib/fnKey.js watches it
  // (an event tap, once Accessibility is on; setup asks for that first) and
  // keeps its tap from opening the emoji picker, and its downs and ups go to
  // the setup window, for whichever practice screen's key it is.
  let _onboardingFnSlots = [];
  let _onboardingFnOff = null;
  state.registerOnboardingHotkeys = () => {
    if (!state.isOnboarding()) return;
    try {
      // A solo key (one right-side modifier, lib/soloKey.js) is no accelerator:
      // the setup window catches it itself (onboarding.js, its key-up fallback).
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
      // globalShortcut.register RETURNS FALSE (no throw) when the OS already owns
      // the accelerator — Ctrl+Space is a classic case (Windows IME / layout
      // switch). Unregister first for a clean slate, then check the result and
      // log it, so a silent failure is visible (and the renderer's in-window
      // keydown fallback is the other path when the window has focus).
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
  // Setup is over (complete-onboarding): Fn is the real hotkeys' now, or the
  // system's again.
  state.endOnboardingHotkeys = () => {
    _onboardingFnSlots = [];
    if (_onboardingFnOff) { try { _onboardingFnOff(); } catch { /* already gone */ } _onboardingFnOff = null; }
    try { require('./lib/fnKey').want('onboarding', false); } catch { /* not on this platform */ }
  };

  const hasAuthUser = !!store.get("authUser");
  // Did this launch open the app itself, or the sign-in / setup / code screen?
  // Everything that asks macOS for a consent (System Events above all) starts
  // only in the first case. Over those screens it would ambush the user, and
  // setup asks for System Events itself, with words (onboarding step 2).
  // Leaving them, complete-onboarding starts it all.
  let _openedTheApp = false;
  if (hasAuthUser && (store.get("onboardingInProgress") || store.get("permissionsStepPending"))) {
    // Authenticated but never FINISHED the onboarding tour (e.g. quit mid-tour on
    // a brand-new account). They must complete it — send them back into onboarding
    // rather than the app. The onboarding renderer detects the live session and
    // resumes straight into the tour (no re-login). The marker is set from the
    // server onboarding status and cleared on completion, so it's offline-safe.
    windowManager.createOnboardingWindow(store);
    state.registerOnboardingHotkeys();
    if (state.onboardingWindow) state.onboardingWindow.on('focus', () => state.registerOnboardingHotkeys());
  } else if (hasAuthUser && await authApi.checkExistingSessionMfa()) {
    // Signed in, but the account turned on two-step verification since this
    // session was issued (another device, or before the feature existed). The
    // API refuses the session as it stands; the onboarding window's code
    // screen finishes it and hands over to the app.
    _breadcrumb("existing session owes a second step — opening the code screen");
    windowManager.createOnboardingWindow(store);
    state.registerOnboardingHotkeys();
    if (state.onboardingWindow) state.onboardingWindow.on('focus', () => state.registerOnboardingHotkeys());
  } else if (hasAuthUser) {
    // An authenticated user with no pending tour is an existing user — never put
    // them back through onboarding, even if `onboardingComplete` is missing
    // (legacy installs that predate the flag). Backfill it so the rest of the app
    // treats them as done.
    if (!store.get("onboardingComplete")) store.set("onboardingComplete", true);
    // Always create the overlay window, even at login-launch — skipping its
    // creation entirely (the old behavior) meant no window ever existed, so no
    // taskbar button ever appeared until the user quit and manually relaunched.
    // For a quiet cold boot, minimize it shortly after instead of skipping it:
    // taskbar presence is immediate (skipTaskbar:false), the window just isn't
    // left sitting open on screen. The delay lets the Win11 acrylic reveal
    // sequence in windowManager.js (an invisible maximize/unmaximize "wake"
    // cycle, ~1s, see createOverlayWindow) finish undisturbed — minimizing
    // mid-sequence would interrupt that transition.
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
  // The Dock icon's menu (macOS), signed in or not; once the tray exists it
  // keeps the menu current (lib/trayController.js updateDockMenu).
  try { require('./lib/trayController').initDock(store); } catch (e) { console.warn('[dock] menu failed:', e.message); }


  // ── Deferred heavy startup ──────────────────────────────────────────────────
  // uiohook and the focus tracker are deliberately NOT started inline:
  //
  //  • uIOhook.start() installs system-wide LOW-LEVEL keyboard/mouse hooks —
  //    every keystroke and mouse move on the PC routes through this process.
  //    Starting it while launch is CPU-saturated (renderer bundle eval, acrylic,
  //    PowerShell JIT, AV scanning a fresh install) starves the hook callbacks
  //    and lags input for the WHOLE system — the machine "freezes" right after
  //    the app opens. Deferring it until launch settles eliminates that.
  //    Hotkeys are unaffected — they use globalShortcut (an OS API, registered
  //    above); uiohook only powers hold-detection / selection tracking, which
  //    nobody exercises in the first seconds.
  //
  //  • startAppTracking() spawns a PowerShell watcher whose JIT startup is
  //    CPU-heavy; staggering it keeps the launch window light.
  //
  // uiohook listeners (.on) registered by modules above are inert until start()
  // — events simply begin flowing once it runs.
  const _startInputHook = () => {
    // Once: it is also called the moment Accessibility turns on (ipc/auth.js
    // permissions:done), so a hotkey watched by it works without a restart.
    if (state.uiohookStarted) return;
    // macOS: only if Accessibility permission is already granted. Without it,
    // uiohook.start() causes a native crash (SIGSEGV via CGEventTap) that JS
    // try-catch cannot intercept, silently killing the process.
    const _accGranted = process.platform !== 'darwin' ||
      require('electron').systemPreferences.isTrustedAccessibilityClient(false);
    if (_accGranted) {
      try {
        _breadcrumb("uIOhook.start() — installing low-level input hook"); // native; can SIGSEGV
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
  // Gate on onboarding too, not just Accessibility: once Accessibility is
  // granted mid-onboarding (its restart lands back in the flow), the hook would
  // start during the signup/tour screens — and the selection watcher it powers
  // (magic dot) runs System Events AppleScript on text selections, firing the
  // Automation consent over the signup form. complete-onboarding starts it.
  // _openedTheApp, not onboardingComplete: that flag outlives a sign-out.
  if (_openedTheApp) setTimeout(_startInputHook, 5000);
  state.startInputHook = _startInputHook;

  // Start background app focus tracker — builds recentApps list for the context
  // bar. On macOS its first AppleScript poll fires the one-time Automation
  // consent, so it must NOT run while the user is still on the signup screen:
  // only when this launch opened the app (complete-onboarding starts it for
  // everyone else the moment they finish).
  if (_openedTheApp) {
    const { startAppTracking } = require('./lib/focusTracker');
    setTimeout(() => { try { startAppTracking(); } catch (e) { console.warn('[appTracker] start failed:', e.message); } }, 3000);
  }

  // Run DB migrations and initial cloud sync if user is logged in
  const authUser = store.get("authUser", null);
  if (authUser?.sub) {
    // A company's app asks for its admins' policy now and every 10 minutes
    // (lib/companyPolicy.js); it uses the one it kept until the answer comes.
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
        // Merge: cloud is source of truth for anything it knows about; local-only
        // entries (mid-flight saves) survive; twins of one conversation collapse
        // to one — the rule lives in lib/historyMerge.js, shared with the
        // post-sign-in sync in ipc/auth.js.
        const local = store.get("chatHistory", []);
        const merged = require('./lib/historyMerge').mergeCloudHistory(cloud, local);
        store.set("chatHistory", merged);
        console.log(`[SYNC] Startup: merged ${cloud.length} cloud + ${local.length} local -> ${merged.length} after dedup`);
      } catch (e) {
        console.error('[SYNC] Startup sync error:', e.message);
      }
    }).catch(e => console.error('[DB] Migration error:', e.message));
  }

  // Only create the pill/strip window when a user is actually logged in
  const isLoggedIn = !!store.get("authUser");
  if (isLoggedIn) {
    // Boots collapsed and honors floatingBtnEnabled internally (hidden if
    // the user had it turned off) — one singleton for both the pill and the
    // strip now, so no separate floatingBtnEnabled-gated create call.
    setTimeout(() => windowManager.createPillWindow(store), 500);
    if (store.get("stripAlwaysShow", false)) {
      // noMorph: at launch there's no pill click to grow out of — a plain fade-in
      // avoids the clipped header-only frame the morph flashes.
      setTimeout(() => windowManager.expandStrip(store, { screenContext: "", mode: "command", noMorph: true }), 900);
    }
    // Pre-warm Deepgram WebSocket so the first dictation has zero connection latency
    setTimeout(() => {
      try {
        const { pool } = require('./lib/deepgramStream');
        const dictWords = (store.get('dictionary', []) || []).map(d => `${d.word || d}:2`);
        pool.prewarm({ keywords: dictWords });
      } catch {}
    }, 2000);
  }

  // Perf heartbeat: one [perf] line every 5 min with CPU%/memory per process,
  // window names resolved from webContents pids. When a "QuickMind is lagging"
  // report comes in, the log answers WHICH window instead of guessing.
  setInterval(() => {
    try {
      const pidNames = {};
      const label = (win, name) => {
        try { if (win && !win.isDestroyed()) pidNames[win.webContents.getOSProcessId()] = name; } catch {}
      };
      label(state.mainWindow, 'overlay');
      label(state.miniStripWindow, 'pill/strip'); // one window now, both states
      label(state.onboardingWindow, 'onboarding');
      let totCpu = 0, totMem = 0;
      const parts = app.getAppMetrics().map((m) => {
        const cpu = m.cpu?.percentCPUUsage || 0;
        const mem = Math.round((m.memory?.workingSetSize || 0) / 1024); // KB → MB
        totCpu += cpu; totMem += mem;
        const name = pidNames[m.pid] || m.serviceName || m.type;
        return `${name}=${cpu.toFixed(1)}%/${mem}MB`;
      });
      console.log(`[perf] total=${totCpu.toFixed(1)}%/${totMem}MB | ${parts.join(' ')}`);
    } catch { /* metrics unavailable — skip this beat */ }
  }, 5 * 60 * 1000);

} catch (e) {
  console.error('[whenReady] Fatal startup error:', e);
}
});

app.on("window-all-closed", () => {
  // CRITICAL diagnostic: on Windows this quits the app. If the app "crashes"
  // silently (no dump, clean log) this is the prime suspect — the breadcrumb
  // makes a clean quit unmistakable vs a true native crash.
  _breadcrumb(`window-all-closed (platform=${process.platform})${process.platform !== "darwin" ? " → app.quit()" : " → staying alive"}`);
  if (process.platform !== "darwin") app.quit();
});

// Lifecycle breadcrumbs — distinguish an intentional/clean exit from a crash.
app.on("quit", (_e, code) => {
  _breadcrumb(`app 'quit' (exitCode=${code})`);
  try { require("./lib/crashLog").markCleanShutdown(); } catch {}
});

// Replay any queued write operations as soon as network connectivity returns.
app.on("online", () => {
  flushQueue().catch(() => {});
});

// Quit waits — capped — for the note editors to flush. Nothing did before: the
// strip's 700 ms debounce and any save on the wire died with the process. The
// first before-quit is cancelled, the renderers are asked (lib/notesFlush.js),
// and quit() is called again; the second pass goes straight through.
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
  // After the notes flushed (before-quit), which needed the session. A
  // restart QuickMind made itself keeps it (lib/authRemember.js).
  try { if (authRemember.onQuit(store)) console.log('[auth] "Remember me" was off — this session is forgotten on quit'); } catch { /* the next launch forgets it */ }
  globalShortcut.unregisterAll();
  if (state.uiohookStarted) uIOhook.stop();
  try { require('./lib/deepgramStream').pool.destroy(); } catch {}
});

// ── Cross-machine settings sync ─────────────────────────────────────────────
// Settings (AI voice mode, model, theme, …) push to the cloud on every change and
// pull at launch/login — but a machine left RUNNING never re-pulled, so a change
// made on another machine didn't show until restart (e.g. turning AI voice OFF on
// one Mac while another stayed ON). Re-pull when the app regains focus so coming
// back to a machine syncs it. Debounced to avoid hammering the server on every
// alt-tab; last-writer-wins via _settingsModifiedAt keeps a newer LOCAL change.
let _lastSettingsResync = 0;
async function _resyncSettingsFromCloud(reason) {
  const userId = store.get('dbUserId');
  if (!userId) return;
  const now = Date.now();
  // This resync exists to pick up settings changed on ANOTHER device — a rare
  // event. At 20s it fired on nearly every strip/overlay focus (dozens of
  // cloud GETs per user-hour of pure waste, multiplied across all users).
  // Local changes apply instantly regardless; cross-device freshness of ≤5min
  // is plenty for a desktop assistant.
  if (now - _lastSettingsResync < 5 * 60_000) return; // at most once / 5min
  _lastSettingsResync = now;
  try {
    const cloudSettings = await loadUserSettings(userId);
    applyUserSettingsBound(cloudSettings);
    // Nudge the overlay to re-read any settings it caches in the renderer.
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.mainWindow.webContents.send('settings-updated');
    }
    console.log(`[SYNC] Re-pulled settings from cloud (${reason})`);
  } catch (e) { console.warn('[SYNC] settings resync failed:', e.message); }
}
app.on('browser-window-focus', () => {
  _resyncSettingsFromCloud('window-focus');
  // A company's app: an admin's change reaches people within minutes
  // (at most one ask every 2 minutes, lib/companyPolicy.js).
  companyPolicy.refresh({ reason: 'window focus' });
});

// 'activate' maps to applicationShouldHandleReopen ONLY (verified against the
// Electron 33.4.11 app-delegate source) — it fires on Dock clicks / app
// reopen, never on ordinary activations like clicking into the strip (those
// are 'did-become-active', a different event). So no focused-window guard is
// needed: the old one swallowed genuine Dock clicks whenever the strip was
// focused. Restores route through activateMainWindow so _mainActivationUntil
// is armed and the Space switch the restore triggers can't be yanked back by
// the strip's deferred re-assert.
app.on("activate", () => {
  if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
  // A VISIBLE QUICKDOT MEANS THE USER IS ON THE FLOATING PANEL, NOT REOPENING
  // THE APP. Dragging the QuickDot window (or clicking it) activates QuickMind,
  // which macOS reports here as applicationShouldHandleReopen — and without this
  // guard that summoned the main window to the front even when it was minimized
  // or buried behind other apps ("moving the QuickDot brings the main app up").
  // A real Dock click happens with no QuickDot on screen, so this only skips the
  // restore for the panel-interaction case it was never meant to cover. And for
  // a moment after the dot closes: its × closes it 220 ms after the click, and
  // the activation that click caused can land later ("I hit the x button for
  // the quick dot menu, it brings up the overlay" — lib/quickDotReopen.js).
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
  // Visible → do NOTHING. On a real dock click macOS raises the app's windows
  // natively (switching Space if needed); forcing focus() would yank on the
  // multi-Space case.
  console.log(`[winmgr] activate: visible-noop focused=${state.mainWindow.isFocused()}`);
});
