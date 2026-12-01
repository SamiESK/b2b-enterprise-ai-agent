const { contextBridge, ipcRenderer } = require("electron");

/* ══════════════════════════════════════════════════════════════════════════
   Merged preload for the single pill⇄strip window.
   Exposes BOTH window.floatAPI (the ported floating-btn.js, collapsed pill)
   AND window.stripAPI (the strip's own ES-module app, expanded view) on the
   same page — they used to be two separate windows with one preload each.
   A handful of methods share an identical name AND an identical underlying
   IPC channel across the two old files (get-settings, transcribe-audio, the
   pill:open-meeting / meeting:* channels) — those are defined ONCE below and
   aliased into both namespaces rather than duplicated. Where the same METHOD
   NAME instead maps to two DIFFERENT channels (closeStrip, onAppContext),
   both stay — they're separate, correctly-namespaced actions, not a
   collision, since window.floatAPI.* and window.stripAPI.* are distinct
   objects.
   ═══════════════════════════════════════════════════════════════════════ */

// ── Shared: same name AND same channel in both old preloads ────────────────
const getSettings          = () => ipcRenderer.invoke("get-settings");
const transcribeAudio      = (audioBuffer, mimeType, opts) =>
  ipcRenderer.invoke("transcribe-audio", { audio: audioBuffer, mimeType, ...(opts || {}) });
const openMeeting          = (id) => ipcRenderer.send('pill:open-meeting', id);
const meetingStop          = () => ipcRenderer.invoke('meeting:stop');
const meetingStats         = () => ipcRenderer.invoke('meeting:stats');
const meetingIsRecording   = () => ipcRenderer.invoke('meeting:is-recording');
const meetingRendererLog   = (level, msg) => ipcRenderer.send('meeting:renderer-log', { level, msg });
const reportPanelOpen      = (open) => ipcRenderer.send('strip:panel-open', { open: !!open });
const reportDictationLevel = (lvl) => ipcRenderer.send('strip:dictation-level', Number(lvl) || 0);
const onMeetingRecordingChanged = (cb) => ipcRenderer.on('meeting:recording-changed', (_, data) => cb(data));
// How loud each side of a live meeting is ({ ch: 'far'|'mic', v: 0..1 }), for the pill's waveform.
const onMeetingLevel = (cb) => ipcRenderer.on('meeting:level', (_, data) => cb(data));
const onMeetingFinished    = (cb) => ipcRenderer.on('meeting:finished', (_, data) => cb(data));
// The meeting is recording ONE side — Screen & System Audio Recording is not
// granted (or the capture failed). { reason, cause, permission, coached }.
const onMeetingDegraded    = (cb) => ipcRenderer.on('meeting:degraded', (_, data) => cb(data));

contextBridge.exposeInMainWorld("stripAPI", {
  // General settings (VAD etc) — shared, see above
  getSettings,
  saveSettings: (settings) => ipcRenderer.invoke("save-settings", settings),
  onMagicDotChanged: (cb) => ipcRenderer.on("settings:magic-dot-changed", (_, val) => cb(val)),
  // macOS glass shade, pushed as a ready-made `rgba(...)` for --bg. The strip
  // gets its OWN alpha, not the overlay's — see backdrop.macStripAlpha.
  onGlassTintCss: (cb) => ipcRenderer.on("glass:tint-css", (_, d) => cb(d)),

  // Strip-specific settings from electron-store
  getStripSettings: () => ipcRenderer.invoke("get-strip-settings"),

  // Get current theme from electron-store (shared with main overlay)
  getTheme: () => ipcRenderer.invoke("get-theme"),

  // Process a command
  processCommand: (payload) => ipcRenderer.invoke("process-command", payload),

  // Transcribe audio — shared, see above
  transcribeAudio,
  // Text-to-speech — read an AI response aloud (returns { audioBase64, mime } or { error })
  synthesizeSpeech: (text) => ipcRenderer.invoke("synthesize-speech", { text }),

  // Paste result back into last focused app
  // fromAnswer: an AI answer marked for pasting (not text typed to paste as-is).
  replaceSelection: (text, opts) => ipcRenderer.send("replace-selection", { text, fromAnswer: !!(opts && opts.fromAnswer) }),

  // Cancel the active AI stream
  cancelStream: () => ipcRenderer.send("strip:cancel-stream"),
  // The rest of the latest answer, which reached its length limit (ipc/strip.js).
  continueAnswer: () => ipcRenderer.send("strip-continue-answer"),

  // Notify main process when strip mic starts/stops (blocks global hotkeys)
  stripMicStarted: () => ipcRenderer.send('strip:mic-started'),
  // getUserMedia failed (mic denied) — main shows the once-per-boot explainer.
  micPermissionDenied: () => ipcRenderer.send('mic-permission-denied'),
  stripMicStopped: () => ipcRenderer.send('strip:mic-stopped'),

  // Tell the floating pill to stop or cancel recording (relay mode)
  pillStop:   () => ipcRenderer.send('strip:pill-stop'),
  pillCancel: () => ipcRenderer.send('strip:pill-cancel'),
  stripAudioLevel: (level) => ipcRenderer.send('strip:audio-level', level),

  // Open overlay to a specific view (e.g. 'historyView', 'meetingsView')
  openOverlayView: (viewId) => ipcRenderer.send("strip:open-overlay-view", viewId),
  // Open a specific note in the overlay (from a note action card)
  openNote: (noteId) => ipcRenderer.send("strip:open-note", noteId),
  // A scheduled task's chat in the main window (ADR 0023): { id } from a live
  // card, or { title, conversationId } from a chat reopened from history.
  openTask: (ref) => ipcRenderer.send("strip:open-task", ref),
  // Open a specific meeting in the overlay's meeting viewer (from a meeting card) —
  // shared with floatAPI's "View Note", see above.
  openMeeting,
  // Open Styles & Rules directly on the Rules sub-tab (from a rule action card)
  openRulesTab: () => ipcRenderer.send("strip:open-rules-tab"),

  // Notes CRUD (same channels the overlay uses — registered in ipc/notes.js)
  getNotes:   ()                => ipcRenderer.invoke("notes:get"),
  createNote: (title, body)     => ipcRenderer.invoke("notes:create", { title, body }),
  updateNote: (id, title, body, base) => ipcRenderer.invoke("notes:update", { id, title, body, base }),
  deleteNote: (id)              => ipcRenderer.invoke("notes:delete", { id }),
  // Every note change from anywhere (overlay editor, AI action, wipe) — ipc/notes.js
  onNotesUpdated: (cb) => ipcRenderer.on("notes-updated", (_, evt) => cb(evt)),
  // Main asks before quit / sign-out; the renderer flushes and answers with the token.
  onNotesFlush: (cb) => ipcRenderer.on("notes:flush", (_, data) => cb(data)),
  notesFlushed: (token) => ipcRenderer.send("notes:flushed", token),

  // Reminders (dismiss from the chat card — same handler as the overlay uses)
  dismissReminder: (id)         => ipcRenderer.invoke("reminders:dismiss", { id }),

  // Copy text to clipboard (works even when window is unfocused)
  copyToClipboard: (text) => ipcRenderer.send("strip:copy-to-clipboard", text),

  // Collapse this window back into the pill (was "close this window" when
  // the strip was its own BrowserWindow — see the report for the rename).
  closeStrip: () => ipcRenderer.send("close-strip"),

  // Collapse this window back into the pill (was "minimize this window").
  minimizeStrip: () => ipcRenderer.send("minimize-strip"),

  // Click-through for transparent areas
  setIgnoreMouse: (ignore, forward) => ipcRenderer.send("strip:set-ignore-mouse", { ignore, forward }),

  // Receive screen context (highlighted text) pushed from main.
  // Buffer early messages so they're available even if the renderer
  // hasn't registered its listener yet (ES modules init asynchronously).
  onScreenContext: (() => {
    let _pending = null;
    ipcRenderer.on("strip-screen-context", (_, text) => { _pending = text; });
    return (cb) => {
      // Deliver any buffered message immediately
      if (_pending) { cb(_pending); _pending = null; }
      // Forward future messages directly
      ipcRenderer.on("strip-screen-context", (_, text) => cb(text));
    };
  })(),

  // Receive mode ("command" | "follow-up" | "dictation")
  onStripMode: (cb) =>
    ipcRenderer.on("strip-mode", (_, mode) => cb(mode)),

  // Receive pre-filled result from pill
  onPrefilledResult: (cb) =>
    ipcRenderer.on("strip-prefilled-result", (_, data) => cb(data)),

  // Receive live settings update when user saves in main overlay settings
  onSettingsUpdated: (cb) =>
    ipcRenderer.on("strip-settings-updated", (_, settings) => cb(settings)),

  // Switch solid vs glass rendering (100% = solid, else transparent)
  onOpacityMode: (cb) =>
    ipcRenderer.on("strip-opacity-mode", (_, mode) => cb(mode)),

  // Receive theme push when overlay switches dark/light
  onThemeChange: (cb) =>
    ipcRenderer.on("strip-theme-changed", (_, theme) => cb(theme)),

  // Push theme back to main (so overlay syncs when strip changes it)
  pushThemeToMain: (theme) =>
    ipcRenderer.send("strip-set-theme", { theme }),

  // Temporarily enable focus so user can type in inputs
  requestFocus: () => ipcRenderer.send("strip-request-focus"),
  // Release focus back after typing so Replace doesn't steal focus
  releaseFocus: () => ipcRenderer.send("strip-release-focus"),

  // Save conversation history to main so follow-up shortcut has full context
  saveConversation: (history, sessionId) =>
    ipcRenderer.send("save-conversation", { history, sessionId }),

  // Imported conversations
  getActiveConversation: () => ipcRenderer.invoke("get-active-conversation"),
  getImportedConversations: () => ipcRenderer.invoke("get-imported-conversations"),
  getConversationMessages: (payload) => ipcRenderer.invoke("get-conversation-messages", payload),
  loadConversationAsActive: (payload) => ipcRenderer.send("load-conversation-as-active", payload),
  deleteImportedConversation: (payload) => ipcRenderer.invoke("delete-imported-conversation", payload),
  onConversationLoaded: (cb) =>
    ipcRenderer.on("conversation-loaded", (_, data) => cb(data)),
  onImportedConversationsUpdated: (cb) =>
    ipcRenderer.on("imported-conversations-updated", (_, convos) => cb(convos)),

  // Save strip settings (strips hotkey, chips, etc.)
  saveStripSettings: (settings) => ipcRenderer.invoke("save-strip-settings", settings),

  // Pause / resume global shortcuts while capturing a hotkey in the strip UI
  beginShortcutCapture: () => ipcRenderer.send("shortcut-capture-begin"),
  endShortcutCapture:   () => ipcRenderer.send("shortcut-capture-end"),
  onShortcutMouseCapture: (cb) => ipcRenderer.on("shortcut-mouse-capture", (_, data) => cb(data)),
  // The Fn (🌐) key while a shortcut is recorded ({ down }): lib/fnKey.js.
  onShortcutFnCapture: (cb) => ipcRenderer.on("shortcut-fn-capture", (_, data) => cb(data || {})),

  // Chat history
  getChatHistory: () => ipcRenderer.invoke("get-chat-history"),
  getHistoryMessages: (payload) => ipcRenderer.invoke("get-history-messages", payload),
  deleteHistoryEntry: (payload) => ipcRenderer.invoke("delete-history-entry", payload),
  clearChatHistory: () => ipcRenderer.invoke("clear-chat-history"),
  onChatHistoryUpdated: (cb) => ipcRenderer.on("chat-history-updated", () => cb()),

  // Text command — same streaming pipeline as voice but triggered from the strip's own input
  textCommand: (payload) => ipcRenderer.send("strip-text-command", payload),

  // User message — shown immediately after transcription, before AI stream starts
  onUserMessage: (cb) => ipcRenderer.on("strip-user-message", (_, data) => cb(data)),

  // Streaming pipeline — pill hands off to strip immediately after transcription
  onStreamIntent: (cb) => ipcRenderer.on("strip-stream-intent", (_, data) => cb(data)),
  onStreamChunk:  (cb) => ipcRenderer.on("strip-stream-chunk",  (_, data) => cb(data)),
  onStreamDone:   (cb) => ipcRenderer.on("strip-stream-done",   (_, data) => cb(data)),
  onPasteResult:  (cb) => ipcRenderer.on("strip-paste-result",  (_, data) => cb(data)),
  onNoteAction:   (cb) => ipcRenderer.on("strip-note-action",   (_, data) => cb(data)),
  onRuleAction:   (cb) => ipcRenderer.on("strip-rule-action",   (_, data) => cb(data)),
  onReminderAction:(cb) => ipcRenderer.on("strip-reminder-action", (_, data) => cb(data)),
  onTaskAction:   (cb) => ipcRenderer.on("strip-task-action",   (_, data) => cb(data)),
  // Shared Screen Context toggle (synced across strip + overlay + pill)
  getScreenContext: () => ipcRenderer.invoke('screen-context:get'),
  setScreenContext: (enabled) => ipcRenderer.send('screen-context:set', enabled),
  onScreenContextChanged: (cb) => ipcRenderer.on('screen-context:changed', (_, v) => cb(v)),
  // A company's app (lib/companyPolicy.js, ADR 0037 addendum 2026-11-06): what
  // this person gets for screen context, MagicDot and running apps, and
  // whether an admin locked it. { active: false } in QuickMind's own app.
  companyPolicyGet: () => ipcRenderer.invoke('company-policy:get'),
  companyPolicySetMine: (key, on) => ipcRenderer.invoke('company-policy:set-mine', key, on),
  onCompanyPolicyChanged: (cb) => ipcRenderer.on('company-policy:changed', (_, snap) => cb(snap)),
  onStreamError:  (cb) => ipcRenderer.on("strip-stream-error",  (_, data) => cb(data)),
  onStreamReconnecting: (cb) => ipcRenderer.on("strip-stream-reconnecting", (_, data) => cb(data)),
  // The server's keep-alive while it works on the answer (every 15 s): the
  // stall timer counts it (src/strip/ipc-handlers.js).
  onStreamAlive:  (cb) => ipcRenderer.on("strip-stream-alive",  (_, data) => cb(data)),

  // The strip closed (minimize, the hotkey): drop what belonged to that
  // opening, keep the chat. A new chat main decided on (lib/stripChat.js: a
  // fresh spoken command, Ask QuickMind on a selection, a data wipe).
  onStripClosed: (cb) => ipcRenderer.on("strip-closed", () => cb()),
  onNewChat:     (cb) => ipcRenderer.on("strip-new-chat", () => cb()),

  // Animate in / out (hotkey toggle)
  onAnimateIn:  (cb) => ipcRenderer.on("strip-animate-in",  () => cb()),
  onAnimateOut: (cb) => ipcRenderer.on("strip-animate-out", () => cb()),

  // Non-morph reveal (cold-GPU first reveal / explicit noMorph open) — the
  // window's bounds are set once by main, not tweened, so it needs its own
  // signal for which top-level view (#collapsedView / #strip) to show.
  // Payload is { mode, restRung } now (restRung keeps a dictation collapse on
  // the listening pill); a bare string is still accepted for older callers.
  onViewMode: (cb) => ipcRenderer.on("strip-view-mode", (_, data) => cb(data)),
  // Is the real cursor over the open strip? Main hit-tests the cursor
  // (windowManager _stripHoverTick); the auto-dismiss countdown holds on it.
  onStripHover: (cb) => ipcRenderer.on("strip-hover", (_, over) => cb(!!over)),
  // Pull the current mode at boot — heals a push that landed before this
  // renderer's listeners existed (see strip:get-view-mode in ipc/strip.js).
  getViewMode: () => ipcRenderer.invoke("strip:get-view-mode"),
  // Main tells the renderer the moment native glass is actually live, so the
  // opaque pre-glass fill can cross-fade out instead of popping.
  onGlass: (cb) => ipcRenderer.on("strip-glass", (_, on) => cb(!!on)),
  // Main's word that its glass engine wants the box reported frame by frame
  // on every collapsed rung (windowManager _ladderLiveWanted → surface-state
  // setLadderLive). Sent with every strip-glass.
  onGlassLadderLive: (cb) => ipcRenderer.on("glass:ladder-live", (_, on) => cb(!!on)),
  // Pull it at boot too — this listener is in the deferred bundle, so the push
  // can land before it exists (see strip:get-glass in ipc/strip.js).
  getGlass: () => ipcRenderer.invoke("strip:get-glass"),
  // Window-morph mode: main tweens the window bounds and the surface just
  // fills it; the panel is pinned at its final size so nothing relayouts.
  onSurfaceMorph: (cb) => ipcRenderer.on("surface-morph", (_, d) => cb(d || {})),
  // The size slider's gesture. Main resizes the window per tick as before, but
  // brackets the drag so the renderer can freeze its layout and carry the
  // change on a transform instead of re-laying out on every frame.
  onScaleGesture: (cb) => ipcRenderer.on("strip-scale-gesture", (_, d) => cb(d || {})),

  // Hotkey pressed while strip is already open — trigger the strip's own mic
  onOverlayMicActive: (cb) => ipcRenderer.on('overlay-mic-active', () => cb()),
  onOverlayMicIdle:   (cb) => ipcRenderer.on('overlay-mic-idle',   () => cb()),
  onCmdMicStart:   (cb) => ipcRenderer.on("strip-cmd-mic-start",   () => cb()),
  // Pill stop/cancel buttons controlling the strip's mic in relay mode
  onCmdMicStop:    (cb) => ipcRenderer.on("strip-cmd-mic-stop",    () => cb()),
  onCmdMicCancel:  (cb) => ipcRenderer.on("strip-cmd-mic-cancel",  () => cb()),

  // Strip-relay mode: show/hide the listening UI while pill records hidden
  onCmdListening:   (cb) => ipcRenderer.on("strip-cmd-listening",   () => cb()),
  onHideListening:  (cb) => ipcRenderer.on("strip-hide-listening",  () => cb()),
  onShowProcessing: (cb) => ipcRenderer.on("strip-show-processing", () => cb()),
  // Strip size, from the strip's OWN settings panel. No `preview` flag: this
  // panel lives inside the strip, so the window is already open and resizes
  // under the cursor. Returns the clamped scale main actually applied.

  // Dictation relay: main confirms the paste actually landed ({ app, pasted })
  onDictDone:       (cb) => ipcRenderer.on("strip-dict-done", (_e, d) => cb(d)),
  // Live caption: the utterance-so-far while a relay recording streams to Deepgram

  // Resume media playback after strip mic recording ends
  resumeMedia: () => ipcRenderer.send("strip:resume-media"),

  // Keyboard typing mode: strip opens and waits for user to type a command
  onTypeMode: (cb) => ipcRenderer.on("strip-enter-type-mode", (_, data) => cb(data)),

  // DB-backed active conversation
  getConvActive:  ()     => ipcRenderer.invoke("conversation:get-active"),
  startNewConv:   ()     => ipcRenderer.invoke("conversation:new"),
  setConvActive:  (id)   => ipcRenderer.invoke("conversation:set-active", { conversationId: id }),
  clearConv:      ()     => ipcRenderer.invoke("conversation:clear"),
  onConversationSaved: (cb) => ipcRenderer.on("strip-conversation-saved", (_, data) => cb(data)),
  onMemoriesUsed: (cb) => ipcRenderer.on("strip-memories-used", (_, data) => cb(data)),

  onModelUsed:    (cb) => ipcRenderer.on("strip-model-used",    (_, data) => cb(data)),
  onPremiumExhausted: (cb) => ipcRenderer.on("strip-premium-exhausted", (_, data) => cb(data)),
  onStep:          (cb) => ipcRenderer.on("strip-step", (_, data) => cb(data)),
  onFileReady:    (cb) => ipcRenderer.on("strip-file-ready",    (_, data) => cb(data)),
  downloadFile:   (filename, base64, opts) => ipcRenderer.invoke('file:download', { filename, base64, silent: !!(opts && opts.silent) }),
  regenFile:      (spec)             => ipcRenderer.invoke('file:regen-from-spec', spec),
  saveToDrive:     (payload)         => ipcRenderer.invoke('google-drive:save', payload),
  connectIntegration: (provider)    => ipcRenderer.invoke('integrations:connect', { provider }),
  showInFolder:   (path)             => ipcRenderer.invoke('file:show-in-folder', path),

  // Phase narration while the AI works — "Reading your file…", "Looking at your
  // screen…", "Gathering your context…", "Searching the web…", "Using <model>…".
  onStatus: (cb) => ipcRenderer.on("strip-status", (_, data) => cb(data)),

  // Web search events
  onSearchStart:  (cb) => ipcRenderer.on("strip-search-start",  (_, data) => cb(data)),
  onSearchImages: (cb) => ipcRenderer.on("strip-search-images", (_, data) => cb(data)),
  onSources:      (cb) => ipcRenderer.on("strip-sources",       (_, data) => cb(data)),
  openExternalUrl: (url) => ipcRenderer.invoke("open-external-url", url),

  // Integration write actions — fired when Claude signals an action in its response
  onActionPending: (cb) => ipcRenderer.on("strip-action-pending", (_, data) => cb(data)),
  // How a QuickMind Assistant run ended (ADR 0025; ipc/assistant.js).
  onAssistantResult: (cb) => ipcRenderer.on("strip-assistant-result", (_, data) => cb(data)),
  // A QuickMind Assistant run in this strip (ADR 0025): its steps, questions
  // and confirmations, and the user's answers. Main takes an answer only from
  // the window the run is in (ipc/assistant.js).
  onAssistantEvent: (cb) => ipcRenderer.on("strip-assistant-event", (_, ev) => cb(ev)),
  assistantAnswer:  (id, payload) => ipcRenderer.send("assistant:answer", { ...(payload || {}), id }),
  assistantConfirm: (id, payload) => ipcRenderer.send("assistant:confirm-result", { ...(payload || {}), id }),
  assistantActivity: () => ipcRenderer.send("assistant:activity"),
  assistantStop:    () => ipcRenderer.send("assistant:stop"),
  assistantSpeak:   (text) => ipcRenderer.invoke("assistant:speak", { text }),
  assistantTranscribe: (audio, mimeType, hints) => ipcRenderer.invoke("assistant:transcribe", { audio, mimeType, hints }),
  executeAction: (provider, action, payload) =>
    ipcRenderer.invoke("integrations:execute-action", { provider, action, payload }),
  // MCP tool calls (ADR 0011) — same confirm-first shape as executeAction above.
  executeMcpToolCall: (serverId, toolName, args) =>
    ipcRenderer.invoke("mcp:execute-tool-call", { serverId, toolName, args }),

  // File attachment
  parseFile:         (filePath) => ipcRenderer.invoke("parse-file", { filePath }),
  notifyFileAttached: (fileData) => ipcRenderer.send("strip-file-attached", fileData),
  notifyFileCleared:  ()         => ipcRenderer.send("strip-file-cleared"),
  // Main → renderer: the attachment was consumed by a command (e.g. command
  // mode) — drop the file chip so it isn't re-sent on the next command.
  onClearFile:        (cb)       => ipcRenderer.on("strip-clear-file", () => cb()),
  // Open file picker dialog (returns array of paths or null if cancelled)
  openFilePicker: () => ipcRenderer.invoke("open-file-picker"),

  // Dynamically resize the strip window (keeps bottom edge fixed)
  setHeight: (height) => ipcRenderer.send("strip:set-height", { height }),

  // Receive height from main — applies CSS height with smooth transition
  onApplyHeight: (cb) => ipcRenderer.on('strip:apply-height', (_, h) => cb(h)),

  // App context bar — list of recently focused apps pushed from main process
  // (a DIFFERENT channel from floatAPI.onAppContext below — same name,
  // different consumer, kept separate; see this file's header comment)
  onAppContext: (cb) => ipcRenderer.on("strip-app-context", (_, payload) => cb(payload)),

  // Fetch all currently running apps (maintained by watcher, instant)
  getAllRunningApps: () => ipcRenderer.invoke('app-context:get-all-apps'),
  // Fetch recently-focused apps instantly (icons already cached, no AppleScript)
  getRecentApps: () => ipcRenderer.invoke('app-context:get-recent-apps'),
  // Fetch currently open apps (for the + picker)
  getOpenApps: () => ipcRenderer.invoke('app-context:get-open-apps'),
  // Real-time app open/close events from the watcher
  onAllAppsChanged: (cb) => ipcRenderer.on('strip-all-apps-changed', (_, data) => cb(data)),
  // Real-time browser tab updates from the background poller

  // Fetch all tabs for a browser app (for the tab sub-picker)
  getBrowserTabs: (appName, hwnd, exePath) => ipcRenderer.invoke('app-context:get-browser-tabs', { appName, hwnd, exePath }),

  // Report currently displayed chips (focused + pinned) to main so pill streaming can use them
  reportSelectedApps: (apps) => ipcRenderer.send('strip:report-selected-apps', apps),

  // ── Native acrylic context-picker window ─────────────────────────────────────
  // Open/toggle the "+" picker as a separate WCA-acrylic window.
  openContextPicker: (payload) => ipcRenderer.send('context-picker:open', payload),
  // Selection changed in the picker window → apply it in the strip.
  onContextPickerApply: (cb) => ipcRenderer.on('context-picker:apply', (_e, payload) => cb(payload)),
  // The picker window closed (clear the strip's open flag).
  onContextPickerClosed: (cb) => ipcRenderer.on('context-picker:closed', () => cb()),
  // The picker's "Upload File" was clicked → run the strip's file-attach flow.
  onContextPickerUploadFile: (cb) => ipcRenderer.on('context-picker:upload-file', () => cb()),

  // ── Meeting capture — shared wrappers, see top of file ──────────────────────
  meetingCheckSupport:      ()     => ipcRenderer.invoke('meeting:check-support'),
  meetingDisclosureAccepted:()     => ipcRenderer.invoke('meeting:disclosure-accepted'),
  meetingAcceptDisclosure:  ()     => ipcRenderer.invoke('meeting:accept-disclosure'),
  meetingDetectApp:         ()     => ipcRenderer.invoke('meeting:detect-app'),
  meetingGetSystemSource:   ()     => ipcRenderer.invoke('meeting:get-system-source'),
  meetingStart:             ()     => ipcRenderer.invoke('meeting:start'),
  meetingStop,
  meetingStats,
  meetingIsRecording,
  meetingSendSystemChunk:   (chunk) => ipcRenderer.send('meeting:system-chunk', chunk),
  meetingSendMicChunk:      (chunk) => ipcRenderer.send('meeting:mic-chunk', chunk),
  // Needed by the shared PCM capture: on macOS with no desktopCapturer source
  // it falls back to getDisplayMedia for system audio. Without this the strip
  // would silently capture mic only.
  platform:                 process.platform,
  meetingSendMicActivity:   (intervals) => ipcRenderer.send('meeting:mic-activity', intervals),
  meetingRendererLog,
  reportPanelOpen,
  reportDictationLevel,
  onMeetingAutoStopped:     (cb)   => ipcRenderer.on('meeting:auto-stopped', (_, data) => cb(data)),
  // Main sends this POINT-TO-POINT to whichever window called meeting:start, so
  // the strip needs its own copy — the overlay having one does the strip no good
  // when the strip is the capture owner. See ipc/meeting.js _sendCaptureMode.
  onMeetingCaptureMode:     (cb)   => ipcRenderer.on('meeting:capture-mode', (_, data) => cb(data)),
  // Main saw only digital silence from the call's audio: re-acquire it (src/shared/pcmCapture.js).
  onMeetingRestartSystemAudio: (cb) => ipcRenderer.on('meeting:restart-system-audio', (_, data) => cb(data)),
  // Live dictation on/off, for the notes editor's listening indicator.
  onDictationState:         (cb)   => ipcRenderer.on('dictation:state', (_, data) => cb(data)),
  // Direct-to-note dictation: the strip is a non-activating panel, so a normal
  // ⌘V paste lands in the app behind it, never the open note. Main asks this
  // note to take the text; the note re-checks the caret and replies whether it
  // did (main pastes normally if not). setDictationTarget mirrors, to main,
  // whether the caret is in the note right now, so it only asks when it should.
  setDictationTarget:       (v)    => ipcRenderer.send('strip:dictation-target', !!v),
  onInsertDictation:        (cb)   => ipcRenderer.on('dictation:insert-into-note', (_, data) => cb(data)),
  dictationInserted:        (id, ok) => ipcRenderer.send('strip:dictation-inserted', { id, ok: !!ok }),
  onMeetingRecordingChanged,
  onMeetingFinished,
  onMeetingDegraded,
  // Opens the Screen & System Audio Recording pane with the drag-to-grant bar
  // over it (ipc/auth.js request-screen-recording-permission).
  requestScreenRecordingPermission: () => ipcRenderer.invoke('request-screen-recording-permission'),
  // Meeting results — forwarded via main process IPC
  meetingKeepMemories:      (id)   => ipcRenderer.invoke('meeting:keep-memories', id),
  meetingGetList:            ()     => ipcRenderer.invoke('meeting:get-list'),
});

contextBridge.exposeInMainWorld("floatAPI", {
  // Live dictation level → main → overlay notes waveform. See floating-btn.js.
  reportDictationLevel,
  // The pill's Stop while QuickMind Assistant works (ADR 0025).
  assistantStop: () => ipcRenderer.send("assistant:stop"),
  // Drag / position (no-ops kept for compat)
  moveBy:       (dx, dy) => ipcRenderer.send("floating-btn-move-by", { dx, dy }),
  savePosition: ()       => ipcRenderer.send("floating-btn-save-pos"),
  // Drag the pill → main follows the cursor and snaps to the nearest anchor.
  pillDragStart:   () => ipcRenderer.send("pill-drag-start"),
  pillDragEnd:     () => ipcRenderer.send("pill-drag-end"),
  onPillDragEnded: (cb) => ipcRenderer.on("pill-drag-ended", () => cb()),
  onPillAnchor:    (cb) => ipcRenderer.on("pill-anchor", (_, anchor) => cb(anchor)),

  // Toggle window interactivity (hover expand/collapse) — collapsed-pill-only,
  // see ipc/pill.js floating-pill-set-interactive for the viewMode guard.
  setInteractive: (val)  => ipcRenderer.send("floating-pill-set-interactive", val),

  // Main process notifies renderer when cursor is outside window bounds
  onCursorOutside: (cb)  => ipcRenderer.on('pill-cursor-outside', () => cb()),
  onPillHover:     (cb)  => ipcRenderer.on('pill-hover', (_, open) => cb(!!open)),

  // Trigger dictation from a click (tells main to set mode then echo start-recording back)
  triggerDictation: () => ipcRenderer.send("floating-btn-trigger"),
  // Always starts dictation regardless of last used mode (left black half)
  triggerDictationDirect: () => ipcRenderer.send("pill-trigger-dictation"),
  // Pill renderer hit an error state — mirror it into the main log (Terminal-
  // visible) and, for mic denials, trigger the once-per-boot explainer.
  reportPillError: (message) => ipcRenderer.send("pill-error-state", message),
  // Always starts command mode (right blue half click)
  triggerCommandDirect: () => ipcRenderer.send("pill-trigger-command"),

  // Settings / keys — shared, see top of file
  getSettings,

  // Dictionary (for whisper prompt injection)
  getDictionary:           () => ipcRenderer.invoke("dictionary:get"),
  deleteDictionaryWord:    (id)   => ipcRenderer.invoke("dictionary:delete", { id }),
  suppressDictionaryWord:  (word) => ipcRenderer.invoke("dictionary:suppress", { word }),
  // Undo for a learned SPELLING RULE. The word stays; only the rule comes off.
  clearDictionarySubstitution: (id) => ipcRenderer.invoke("dictionary:clear-substitution", { id }),

  // Streaming STT — Deepgram WebSocket (primary path)
  startStream:  (mimeType) => ipcRenderer.invoke("deepgram:start", { mimeType }),
  sendChunk:    (chunk)    => ipcRenderer.send("deepgram:chunk", chunk),
  stopStream:   ()         => ipcRenderer.invoke("deepgram:stop"),
  abortStream:  ()         => ipcRenderer.send("deepgram:abort"),
  // Cancelled, but KEEP what was said. Closes the socket cleanly instead of
  // abandoning it, so main can park the transcript behind an undo toast.
  holdStream:   (opts)     => ipcRenderer.send("deepgram:hold", opts || {}),

  // Local fast-path cleanup — no server round trip (~1ms)
  localCleanup:  (opts) => ipcRenderer.invoke("local-cleanup", opts),

  // Transcription — batch fallback when streaming unavailable — shared, see top of file
  transcribeAudio,

  // Results back to main
  sendTranscript:    (text, recStartTime, opts) => ipcRenderer.send("dictation-pill-transcript", { text, recStartTime, ...(opts || {}) }),
  startCommandStream:(payload) => ipcRenderer.send("pill-start-stream", payload),
  openStrip:         ()        => ipcRenderer.send("pill-open-strip"),

  // Main → pill: start recording with a config
  onStartRecording: (cb) => ipcRenderer.on("pill-start-recording", (_, data) => cb(data)),

  // A held voice key let go ({ t0 }: when it came up, for the stop sound's
  // timing; { takeId }: the take it ends — lib/voiceGesture.js)
  onPttStop: (cb) => ipcRenderer.on("ptt-stop", (_, d) => cb(d || {})),

  // A press that finishes a hands-free take ({ t0, takeId } likewise; takeId 0:
  // whatever is recording)
  onHandsFreeStop: (cb) => ipcRenderer.on("hands-free-stop", (_, d) => cb(d || {})),

  // A double-tap: the take goes on hands-free, with × and ✓ ({ takeId })
  onLockHandsFree: (cb) => ipcRenderer.on("pill-lock-hands-free", (_, d) => cb(d || {})),

  // One tap of a voice key: the take is thrown away without a word ({ takeId,
  // hint: say how the key works })
  onTapAlone: (cb) => ipcRenderer.on("pill-tap-alone", (_, d) => cb(d || {})),

  // A hotkey's modifier went down: wake the sound output (lib/uiSound.js warm)
  onSoundWarm: (cb) => ipcRenderer.on("sound-warm", () => cb()),

  // Media is about to resume: release the mic first (AirPods call mode)
  onReleaseMic: (cb) => ipcRenderer.on("pill-release-mic", () => cb()),

  // Keep the mic open before the key (lib/readyMic.js): the setting, the
  // permission and setup, and word when the setting changes.
  micReadyInputs:    () => ipcRenderer.invoke("mic:ready-inputs"),
  onMicReadyChanged: (cb) => ipcRenderer.on("mic-ready-changed", () => cb()),
  // The mic is open (true) or will not be (false): main runs, or drops, the
  // work it held back since the press (lib/micFirst.js).
  micLive: (ok) => ipcRenderer.send("pill-mic-live", !!ok),

  // Notify main that floating pill is no longer recording (takeId: the hotkey
  // take that ended, so its gesture lets go of it; 0 for any other)
  notifyIdle: (takeId) => ipcRenderer.send("floating-pill-idle", Number(takeId) || 0),
  notifyProcessing: () => ipcRenderer.send("floating-pill-processing"),
  // A start the pill could not take (it was transcribing, or a command was
  // answering): main must not go on believing a recording started.
  notifyStartRefused: (takeId) => ipcRenderer.send("floating-pill-start-refused", Number(takeId) || 0),

  // Cancel any in-progress command and reset
  cancelCommand: () => ipcRenderer.send("floating-pill-cancel"),

  // Paste a snippet expansion directly (bypasses AI, no dictation-pill-transcript)
  pasteSnippet: (expansion) => ipcRenderer.send("paste-snippet", { expansion }),

  // Voice mode switched — show animated feedback
  onModeSwitch: (cb) => ipcRenderer.on("mode-switched", (_, data) => cb(data)),

  // Collapse this window back into the pill (openStrip is defined above)
  closeStrip: () => ipcRenderer.send("pill-close-strip"),

  // Strip open/close state changes (main → pill side of this window)
  onStripStateChange: (cb) => ipcRenderer.on("strip-state-changed", (_, data) => cb(data)),

  // Strip mic button active/idle — pill mirrors the listening state
  onStripMicActive: (cb) => ipcRenderer.on('pill-strip-mic-active', () => cb()),
  onStripMicIdle:   (cb) => ipcRenderer.on('pill-strip-mic-idle',   () => cb()),
  onAudioLevel:     (cb) => ipcRenderer.on('pill-audio-level', (_, level) => cb(level)),
  // Pill stop/cancel buttons controlling the strip's mic
  stripRelayStop:   () => ipcRenderer.send('strip-relay-mic-stop'),
  stripRelayCancel: () => ipcRenderer.send('strip-relay-mic-cancel'),

  // Focused app context — updates the dynamic center icon in the pill
  // (a DIFFERENT channel from stripAPI.onAppContext above — see this file's
  // header comment)
  onAppContext: (cb) => ipcRenderer.on("pill-app-context", (_, data) => cb(data)),
  // Phase narration for the pill's busy state — main relays the server's SSE
  // status events here while the strip stays collapsed (see ipc/pill.js).
  onPillStatus: (cb) => ipcRenderer.on("pill-status", (_, data) => cb(data)),
  onPillBusyEnd: (cb) => ipcRenderer.on("pill-busy-end", () => cb()),
  // The busy pill renders at width:max-content but can't paint past its window
  // — the renderer measures what it needs and main resizes to match.
  setBusyWidth: (w) => ipcRenderer.send("pill-busy-width", w),
  // Which size rung the surface is on, and its measured box. Main needs this so
  // the expand morph can start from the shape that is actually on screen.
  // `live` marks a frame-by-frame sample from the box tracker (surface-state's
  // _trackBoxToGlass): main SNAPS the mask to it instead of easing, so the
  // glass is slaved to the box's real rendered edge during measured-rung
  // transitions rather than running its own (drifting) animation.
  // `ms` — how long the glass may take to reach this rung. The box's own CSS
  // transition owns that number; the mask must not run on a different clock.
  reportRung: (rung, w, h, live, ms, cut, mode) => ipcRenderer.send("pill-rung", { rung, w, h, live: !!live, ms: Number.isFinite(ms) ? ms : null, cut: !!cut, mode: mode === 'command' ? 'command' : null }),

  // ── Pill notifications (lib/pillNotify.js) ──
  // ONE channel for all four tiers. The pill IS the toast, so there is no
  // second window to address and no per-source channel to add: main pushes an
  // item, the renderer's queue decides whether it tints the bar, swells the
  // shell, or waits for the surface to be free.
  onPillNotify: (cb) => ipcRenderer.on("pill-notify", (_, data) => cb(data)),
  // A button on an ACTIONABLE toast was pressed. The item id round-trips so
  // main can resolve the exact callback it registered (see ipc/pill.js
  // `notify`), rather than the renderer knowing what any action means.
  notifyAction: (id, action) => ipcRenderer.send("pill-notify-action", { id, action }),
  // NO `budNotify` HERE ON PURPOSE. The shade is shown by MAIN, which already
  // knows the tier and the view mode (ipc/pill.js `notify`) — the renderer
  // asking main to do something main could just do was five hops of places for
  // a notification to vanish silently, and it did.
  // NO `onBudAction` HERE ANY MORE. It existed to carry a button press back
  // from the bud WINDOW into this renderer, so the renderer-local handlers (the
  // dictionary Undo) still ran. The band is in this renderer now, so it calls
  // `QMNotify.relay` directly and there is no round trip to carry.

  // Ask MAIN to place a renderer-originated notification in the shade. Resolves
  // true when it took it, false when it could not (mid-morph, collapsed, no room)
  // — and the driver then falls back to the in-panel rail. This is NOT the old
  // `budNotify` round trip: main-originated notifications still never make it.
  showInShade: (item) => ipcRenderer.invoke('shade:show', item),

  // ── THE SHADE (lib/stripShade.js ⇄ ipc/notifyBud.js) ──
  // `{ open: true, item }` puts the band out, `{ open: false }` takes it away
  // because MAIN decided to (a collapse, a morph) and has already restored the
  // window's bounds.
  onShade: (cb) => ipcRenderer.on("strip-shade", (_, v) => cb(v || {})),
  // THE BAND'S HEIGHT IS THE CLOCK. The renderer animates it on Mercury and
  // reports every frame; main sets `{ y: base.y - h, height: base.h + h }` from
  // this one number, so the window's growth and the band's cannot drift and the
  // strip's bottom edge never moves.
  shadeHeight: (h) => ipcRenderer.send("shade:height", h),
  // The band retired itself — hold expired, or its action was answered. Main
  // puts the bounds back and re-pins the size lock.
  shadeDone: () => ipcRenderer.send("shade:done"),
  // Where a notification actually WENT. The renderer has four destinations and
  // several silent fallbacks, and its console is not in the terminal log — so
  // the route is reported to main, which prints one line for it.
  notifyTrace: (d) => ipcRenderer.send("pill-notify-trace", d),

  // Dictionary auto-add notification

  // Indent level changed (voice command: "indent" / "dedent")
  onIndentChanged: (cb) => ipcRenderer.on("dictation-indent-changed", (_, data) => cb(data)),

  // Escape key cancel (from global uiohook — pill is not focusable so can't catch keys itself)
  onEscapeCancel: (cb) => ipcRenderer.on("pill-cancel-via-escape", () => cb()),

  // "Restore" on the cancelled-dictation toast: main hands back the raw
  // transcript it parked so the renderer can run the rest of the pipeline.
  onDictationRestore: (cb) => ipcRenderer.on("dictation-restore", (_, data) => cb(data || {})),

  // Claim/release Escape for the life of a recording — see lib/shortcuts.js.
  // The pill's own listening state (dictation OR command relay), so main can
  // keep it visible across a strip collapse. See collapseStrip.
  reportPillListening: (v) => ipcRenderer.send("floating-pill-listening", !!v),
  // The pill's BUSY (a command still answering) — lib/shortcuts.js.
  reportPillBusy: (v) => ipcRenderer.send("floating-pill-busy", !!v),
  armEscapeGuard:    () => ipcRenderer.send("escape-guard:arm"),
  disarmEscapeGuard: () => ipcRenderer.send("escape-guard:disarm"),

  // Meeting capture blocked dictation — show toast
  onMeetingBlocked: (cb) => ipcRenderer.on("pill-meeting-blocked", () => cb()),
  onMeetingLevel,
  onMeetingRecordingChanged,
  onMeetingFinished,
  onMeetingCapWarning: (cb) => ipcRenderer.on('meeting:cap-warning', (_, data) => cb(data)),

  meetingRendererLog,
  // Meeting recording controls (used by the meeting pill above the floating pill)
  meetingStop,
  meetingStats,
  meetingIsRecording,
  // "View Note" → open the overlay to this meeting
  openMeeting,
});
