const { contextBridge, ipcRenderer } = require("electron");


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
const onMeetingLevel = (cb) => ipcRenderer.on('meeting:level', (_, data) => cb(data));
const onMeetingFinished    = (cb) => ipcRenderer.on('meeting:finished', (_, data) => cb(data));
const onMeetingDegraded    = (cb) => ipcRenderer.on('meeting:degraded', (_, data) => cb(data));

contextBridge.exposeInMainWorld("stripAPI", {
  onStripOpenedBy: (cb) => ipcRenderer.on("strip-opened-by", (_, by) => cb(by)),
  getSettings,
  saveSettings: (settings) => ipcRenderer.invoke("save-settings", settings),
  onMagicDotChanged: (cb) => ipcRenderer.on("settings:magic-dot-changed", (_, val) => cb(val)),
  onGlassTintCss: (cb) => ipcRenderer.on("glass:tint-css", (_, d) => cb(d)),

  getStripSettings: () => ipcRenderer.invoke("get-strip-settings"),

  getTheme: () => ipcRenderer.invoke("get-theme"),

  processCommand: (payload) => ipcRenderer.invoke("process-command", payload),

  transcribeAudio,
  synthesizeSpeech: (text) => ipcRenderer.invoke("synthesize-speech", { text }),

  replaceSelection: (text, opts) => ipcRenderer.send("replace-selection", { text, fromAnswer: !!(opts && opts.fromAnswer) }),

  cancelStream: () => ipcRenderer.send("strip:cancel-stream"),
  continueAnswer: () => ipcRenderer.send("strip-continue-answer"),

  stripMicStarted: () => ipcRenderer.send('strip:mic-started'),
  micPermissionDenied: () => ipcRenderer.send('mic-permission-denied'),
  stripMicStopped: () => ipcRenderer.send('strip:mic-stopped'),

  pillStop:   () => ipcRenderer.send('strip:pill-stop'),
  pillCancel: () => ipcRenderer.send('strip:pill-cancel'),
  stripAudioLevel: (level) => ipcRenderer.send('strip:audio-level', level),

  openOverlayView: (viewId) => ipcRenderer.send("strip:open-overlay-view", viewId),
  canvasOn: () => ipcRenderer.invoke("canvas:on", {}),
  openCanvas: (spec) => ipcRenderer.send("canvas:open-from-strip", { spec }),
  openNote: (noteId) => ipcRenderer.send("strip:open-note", noteId),
  openTask: (ref) => ipcRenderer.send("strip:open-task", ref),
  openMeeting,
  openRulesTab: () => ipcRenderer.send("strip:open-rules-tab"),

  getNotes:   ()                => ipcRenderer.invoke("notes:get"),
  createNote: (title, body)     => ipcRenderer.invoke("notes:create", { title, body }),
  updateNote: (id, title, body, base) => ipcRenderer.invoke("notes:update", { id, title, body, base }),
  deleteNote: (id)              => ipcRenderer.invoke("notes:delete", { id }),
  onNotesUpdated: (cb) => ipcRenderer.on("notes-updated", (_, evt) => cb(evt)),
  onNotesFlush: (cb) => ipcRenderer.on("notes:flush", (_, data) => cb(data)),
  notesFlushed: (token) => ipcRenderer.send("notes:flushed", token),

  dismissReminder: (id)         => ipcRenderer.invoke("reminders:dismiss", { id }),

  copyToClipboard: (text) => ipcRenderer.send("strip:copy-to-clipboard", text),

  closeStrip: () => ipcRenderer.send("close-strip"),

  minimizeStrip: () => ipcRenderer.send("minimize-strip"),

  setIgnoreMouse: (ignore, forward) => ipcRenderer.send("strip:set-ignore-mouse", { ignore, forward }),

  onScreenContext: (() => {
    let _pending = null;
    ipcRenderer.on("strip-screen-context", (_, text) => { _pending = text; });
    return (cb) => {
      if (_pending) { cb(_pending); _pending = null; }
      ipcRenderer.on("strip-screen-context", (_, text) => cb(text));
    };
  })(),

  onStripMode: (cb) =>
    ipcRenderer.on("strip-mode", (_, mode) => cb(mode)),

  onPrefilledResult: (cb) =>
    ipcRenderer.on("strip-prefilled-result", (_, data) => cb(data)),

  onSettingsUpdated: (cb) =>
    ipcRenderer.on("strip-settings-updated", (_, settings) => cb(settings)),

  onOpacityMode: (cb) =>
    ipcRenderer.on("strip-opacity-mode", (_, mode) => cb(mode)),

  onThemeChange: (cb) =>
    ipcRenderer.on("strip-theme-changed", (_, theme) => cb(theme)),

  pushThemeToMain: (theme) =>
    ipcRenderer.send("strip-set-theme", { theme }),

  requestFocus: () => ipcRenderer.send("strip-request-focus"),
  releaseFocus: () => ipcRenderer.send("strip-release-focus"),

  saveConversation: (history, sessionId) =>
    ipcRenderer.send("save-conversation", { history, sessionId }),

  getActiveConversation: () => ipcRenderer.invoke("get-active-conversation"),
  getImportedConversations: () => ipcRenderer.invoke("get-imported-conversations"),
  getConversationMessages: (payload) => ipcRenderer.invoke("get-conversation-messages", payload),
  loadConversationAsActive: (payload) => ipcRenderer.send("load-conversation-as-active", payload),
  deleteImportedConversation: (payload) => ipcRenderer.invoke("delete-imported-conversation", payload),
  onConversationLoaded: (cb) =>
    ipcRenderer.on("conversation-loaded", (_, data) => cb(data)),
  onImportedConversationsUpdated: (cb) =>
    ipcRenderer.on("imported-conversations-updated", (_, convos) => cb(convos)),

  saveStripSettings: (settings) => ipcRenderer.invoke("save-strip-settings", settings),

  beginShortcutCapture: () => ipcRenderer.send("shortcut-capture-begin"),
  endShortcutCapture:   () => ipcRenderer.send("shortcut-capture-end"),
  onShortcutMouseCapture: (cb) => ipcRenderer.on("shortcut-mouse-capture", (_, data) => cb(data)),
  onShortcutFnCapture: (cb) => ipcRenderer.on("shortcut-fn-capture", (_, data) => cb(data || {})),

  getChatHistory: () => ipcRenderer.invoke("get-chat-history"),
  getHistoryMessages: (payload) => ipcRenderer.invoke("get-history-messages", payload),
  deleteHistoryEntry: (payload) => ipcRenderer.invoke("delete-history-entry", payload),
  clearChatHistory: () => ipcRenderer.invoke("clear-chat-history"),
  onChatHistoryUpdated: (cb) => ipcRenderer.on("chat-history-updated", () => cb()),

  textCommand: (payload) => ipcRenderer.send("strip-text-command", payload),

  onUserMessage: (cb) => ipcRenderer.on("strip-user-message", (_, data) => cb(data)),

  onStreamIntent: (cb) => ipcRenderer.on("strip-stream-intent", (_, data) => cb(data)),
  onStreamChunk:  (cb) => ipcRenderer.on("strip-stream-chunk",  (_, data) => cb(data)),
  onStreamDone:   (cb) => ipcRenderer.on("strip-stream-done",   (_, data) => cb(data)),
  onPasteResult:  (cb) => ipcRenderer.on("strip-paste-result",  (_, data) => cb(data)),
  onNoteAction:   (cb) => ipcRenderer.on("strip-note-action",   (_, data) => cb(data)),
  onRuleAction:   (cb) => ipcRenderer.on("strip-rule-action",   (_, data) => cb(data)),
  onReminderAction:(cb) => ipcRenderer.on("strip-reminder-action", (_, data) => cb(data)),
  onTaskAction:   (cb) => ipcRenderer.on("strip-task-action",   (_, data) => cb(data)),
  getScreenContext: () => ipcRenderer.invoke('screen-context:get'),
  setScreenContext: (enabled) => ipcRenderer.send('screen-context:set', enabled),
  onScreenContextChanged: (cb) => ipcRenderer.on('screen-context:changed', (_, v) => cb(v)),
  companyPolicyGet: () => ipcRenderer.invoke('company-policy:get'),
  companyPolicySetMine: (key, on) => ipcRenderer.invoke('company-policy:set-mine', key, on),
  onCompanyPolicyChanged: (cb) => ipcRenderer.on('company-policy:changed', (_, snap) => cb(snap)),
  onStreamError:  (cb) => ipcRenderer.on("strip-stream-error",  (_, data) => cb(data)),
  onStreamReconnecting: (cb) => ipcRenderer.on("strip-stream-reconnecting", (_, data) => cb(data)),
  onStreamAlive:  (cb) => ipcRenderer.on("strip-stream-alive",  (_, data) => cb(data)),

  onStripClosed: (cb) => ipcRenderer.on("strip-closed", () => cb()),
  onNewChat:     (cb) => ipcRenderer.on("strip-new-chat", () => cb()),

  onAnimateIn:  (cb) => ipcRenderer.on("strip-animate-in",  () => cb()),
  onAnimateOut: (cb) => ipcRenderer.on("strip-animate-out", () => cb()),

  onViewMode: (cb) => ipcRenderer.on("strip-view-mode", (_, data) => cb(data)),
  onStripHover: (cb) => ipcRenderer.on("strip-hover", (_, over) => cb(!!over)),
  getViewMode: () => ipcRenderer.invoke("strip:get-view-mode"),
  onGlass: (cb) => ipcRenderer.on("strip-glass", (_, on) => cb(!!on)),
  onGlassLadderLive: (cb) => ipcRenderer.on("glass:ladder-live", (_, on) => cb(!!on)),
  getGlass: () => ipcRenderer.invoke("strip:get-glass"),
  onSurfaceMorph: (cb) => ipcRenderer.on("surface-morph", (_, d) => cb(d || {})),
  onScaleGesture: (cb) => ipcRenderer.on("strip-scale-gesture", (_, d) => cb(d || {})),

  onOverlayMicActive: (cb) => ipcRenderer.on('overlay-mic-active', () => cb()),
  onOverlayMicIdle:   (cb) => ipcRenderer.on('overlay-mic-idle',   () => cb()),
  onCmdMicStart:   (cb) => ipcRenderer.on("strip-cmd-mic-start",   () => cb()),
  onCmdMicStop:    (cb) => ipcRenderer.on("strip-cmd-mic-stop",    () => cb()),
  onCmdMicCancel:  (cb) => ipcRenderer.on("strip-cmd-mic-cancel",  () => cb()),

  onCmdListening:   (cb) => ipcRenderer.on("strip-cmd-listening",   () => cb()),
  onHideListening:  (cb) => ipcRenderer.on("strip-hide-listening",  () => cb()),
  onShowProcessing: (cb) => ipcRenderer.on("strip-show-processing", () => cb()),

  onDictDone:       (cb) => ipcRenderer.on("strip-dict-done", (_e, d) => cb(d)),

  resumeMedia: () => ipcRenderer.send("strip:resume-media"),

  onTypeMode: (cb) => ipcRenderer.on("strip-enter-type-mode", (_, data) => cb(data)),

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
  downloadFile:   (filename, base64, opts) => ipcRenderer.invoke('file:download', { filename, base64, silent: !!(opts && opts.silent), open: !!(opts && opts.open) }),
  regenFile:      (spec, opts)=> ipcRenderer.invoke('file:regen-from-spec', spec, opts),
  saveToDrive:     (payload)         => ipcRenderer.invoke('google-drive:save', payload),
  connectIntegration: (provider)    => ipcRenderer.invoke('integrations:connect', { provider }),
  showInFolder:   (path)             => ipcRenderer.invoke('file:show-in-folder', path),

  onStatus: (cb) => ipcRenderer.on("strip-status", (_, data) => cb(data)),

  onSearchStart:  (cb) => ipcRenderer.on("strip-search-start",  (_, data) => cb(data)),
  onSearchImages: (cb) => ipcRenderer.on("strip-search-images", (_, data) => cb(data)),
  onPicture:      (cb) => ipcRenderer.on("strip-picture",       (_, data) => cb(data)),
  fetchPicture:   (id)     => ipcRenderer.invoke('picture:fetch', id),
  copyPicture:    (base64) => ipcRenderer.invoke('picture:copy', base64),
  onSources:      (cb) => ipcRenderer.on("strip-sources",       (_, data) => cb(data)),
  openExternalUrl: (url) => ipcRenderer.invoke("open-external-url", url),

  onActionPending: (cb) => ipcRenderer.on("strip-action-pending", (_, data) => cb(data)),
  onAssistantResult: (cb) => ipcRenderer.on("strip-assistant-result", (_, data) => cb(data)),
  onAssistantEvent: (cb) => ipcRenderer.on("strip-assistant-event", (_, ev) => cb(ev)),
  assistantAnswer:  (id, payload) => ipcRenderer.send("assistant:answer", { ...(payload || {}), id }),
  assistantConfirm: (id, payload) => ipcRenderer.send("assistant:confirm-result", { ...(payload || {}), id }),
  assistantActivity: () => ipcRenderer.send("assistant:activity"),
  assistantStop:    () => ipcRenderer.send("assistant:stop"),
  assistantSpeak:   (text) => ipcRenderer.invoke("assistant:speak", { text }),
  assistantTranscribe: (audio, mimeType, hints) => ipcRenderer.invoke("assistant:transcribe", { audio, mimeType, hints }),
  executeAction: (provider, action, payload) =>
    ipcRenderer.invoke("integrations:execute-action", { provider, action, payload }),
  executeMcpToolCall: (serverId, toolName, args) =>
    ipcRenderer.invoke("mcp:execute-tool-call", { serverId, toolName, args }),

  parseFile:         (filePath) => ipcRenderer.invoke("parse-file", { filePath }),
  notifyFileAttached: (fileData) => ipcRenderer.send("strip-file-attached", fileData),
  notifyFileCleared:  ()         => ipcRenderer.send("strip-file-cleared"),
  onClearFile:        (cb)       => ipcRenderer.on("strip-clear-file", () => cb()),
  openFilePicker: () => ipcRenderer.invoke("open-file-picker"),

  setHeight: (height) => ipcRenderer.send("strip:set-height", { height }),

  onApplyHeight: (cb) => ipcRenderer.on('strip:apply-height', (_, h) => cb(h)),

  onAppContext: (cb) => ipcRenderer.on("strip-app-context", (_, payload) => cb(payload)),

  getAllRunningApps: () => ipcRenderer.invoke('app-context:get-all-apps'),
  getRecentApps: () => ipcRenderer.invoke('app-context:get-recent-apps'),
  getOpenApps: () => ipcRenderer.invoke('app-context:get-open-apps'),
  onAllAppsChanged: (cb) => ipcRenderer.on('strip-all-apps-changed', (_, data) => cb(data)),

  getBrowserTabs: (appName, hwnd, exePath) => ipcRenderer.invoke('app-context:get-browser-tabs', { appName, hwnd, exePath }),

  reportSelectedApps: (apps) => ipcRenderer.send('strip:report-selected-apps', apps),

  openContextPicker: (payload) => ipcRenderer.send('context-picker:open', payload),
  onContextPickerApply: (cb) => ipcRenderer.on('context-picker:apply', (_e, payload) => cb(payload)),
  onContextPickerClosed: (cb) => ipcRenderer.on('context-picker:closed', () => cb()),
  onContextPickerUploadFile: (cb) => ipcRenderer.on('context-picker:upload-file', () => cb()),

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
  platform:                 process.platform,
  meetingSendMicActivity:   (intervals) => ipcRenderer.send('meeting:mic-activity', intervals),
  meetingRendererLog,
  reportPanelOpen,
  reportDictationLevel,
  onMeetingAutoStopped:     (cb)   => ipcRenderer.on('meeting:auto-stopped', (_, data) => cb(data)),
  onMeetingCaptureMode:     (cb)   => ipcRenderer.on('meeting:capture-mode', (_, data) => cb(data)),
  onMeetingRestartSystemAudio: (cb) => ipcRenderer.on('meeting:restart-system-audio', (_, data) => cb(data)),
  onDictationState:         (cb)   => ipcRenderer.on('dictation:state', (_, data) => cb(data)),
  setDictationTarget:       (v)    => ipcRenderer.send('strip:dictation-target', !!v),
  onInsertDictation:        (cb)   => ipcRenderer.on('dictation:insert-into-note', (_, data) => cb(data)),
  dictationInserted:        (id, ok) => ipcRenderer.send('strip:dictation-inserted', { id, ok: !!ok }),
  onMeetingRecordingChanged,
  onMeetingFinished,
  onMeetingDegraded,
  requestScreenRecordingPermission: () => ipcRenderer.invoke('request-screen-recording-permission'),
  meetingKeepMemories:      (id)   => ipcRenderer.invoke('meeting:keep-memories', id),
  meetingGetList:            ()     => ipcRenderer.invoke('meeting:get-list'),
});

contextBridge.exposeInMainWorld("floatAPI", {
  reportDictationLevel,
  assistantStop: () => ipcRenderer.send("assistant:stop"),
  moveBy:       (dx, dy) => ipcRenderer.send("floating-btn-move-by", { dx, dy }),
  savePosition: ()       => ipcRenderer.send("floating-btn-save-pos"),
  pillDragStart:   () => ipcRenderer.send("pill-drag-start"),
  pillDragEnd:     () => ipcRenderer.send("pill-drag-end"),
  onPillDragEnded: (cb) => ipcRenderer.on("pill-drag-ended", () => cb()),
  onPillAnchor:    (cb) => ipcRenderer.on("pill-anchor", (_, anchor) => cb(anchor)),

  setInteractive: (val)  => ipcRenderer.send("floating-pill-set-interactive", val),

  onCursorOutside: (cb)  => ipcRenderer.on('pill-cursor-outside', () => cb()),
  onPillHover:     (cb)  => ipcRenderer.on('pill-hover', (_, open) => cb(!!open)),

  triggerDictation: () => ipcRenderer.send("floating-btn-trigger"),
  triggerDictationDirect: () => ipcRenderer.send("pill-trigger-dictation"),
  reportPillError: (message) => ipcRenderer.send("pill-error-state", message),
  triggerCommandDirect: () => ipcRenderer.send("pill-trigger-command"),

  getSettings,

  getDictionary:           () => ipcRenderer.invoke("dictionary:get"),
  deleteDictionaryWord:    (id)   => ipcRenderer.invoke("dictionary:delete", { id }),
  suppressDictionaryWord:  (word) => ipcRenderer.invoke("dictionary:suppress", { word }),
  clearDictionarySubstitution: (id) => ipcRenderer.invoke("dictionary:clear-substitution", { id }),

  startStream:  (mimeType) => ipcRenderer.invoke("deepgram:start", { mimeType }),
  sendChunk:    (chunk)    => ipcRenderer.send("deepgram:chunk", chunk),
  stopStream:   ()         => ipcRenderer.invoke("deepgram:stop"),
  abortStream:  ()         => ipcRenderer.send("deepgram:abort"),
  holdStream:   (opts)     => ipcRenderer.send("deepgram:hold", opts || {}),

  localCleanup:  (opts) => ipcRenderer.invoke("local-cleanup", opts),

  transcribeAudio,

  sendTranscript:    (text, recStartTime, opts) => ipcRenderer.send("dictation-pill-transcript", { text, recStartTime, ...(opts || {}) }),
  startCommandStream:(payload) => ipcRenderer.send("pill-start-stream", payload),
  openStrip:         ()        => ipcRenderer.send("pill-open-strip"),

  onStartRecording: (cb) => ipcRenderer.on("pill-start-recording", (_, data) => cb(data)),

  onPttStop: (cb) => ipcRenderer.on("ptt-stop", (_, d) => cb(d || {})),

  onHandsFreeStop: (cb) => ipcRenderer.on("hands-free-stop", (_, d) => cb(d || {})),

  onLockHandsFree: (cb) => ipcRenderer.on("pill-lock-hands-free", (_, d) => cb(d || {})),

  onTapAlone: (cb) => ipcRenderer.on("pill-tap-alone", (_, d) => cb(d || {})),

  onSoundWarm: (cb) => ipcRenderer.on("sound-warm", () => cb()),

  onReleaseMic: (cb) => ipcRenderer.on("pill-release-mic", () => cb()),

  micReadyInputs:    () => ipcRenderer.invoke("mic:ready-inputs"),
  onMicReadyChanged: (cb) => ipcRenderer.on("mic-ready-changed", () => cb()),
  micLive: (ok) => ipcRenderer.send("pill-mic-live", !!ok),

  notifyIdle: (takeId) => ipcRenderer.send("floating-pill-idle", Number(takeId) || 0),
  notifyProcessing: () => ipcRenderer.send("floating-pill-processing"),
  notifyStartRefused: (takeId) => ipcRenderer.send("floating-pill-start-refused", Number(takeId) || 0),

  cancelCommand: () => ipcRenderer.send("floating-pill-cancel"),

  pasteSnippet: (expansion) => ipcRenderer.send("paste-snippet", { expansion }),

  onModeSwitch: (cb) => ipcRenderer.on("mode-switched", (_, data) => cb(data)),

  closeStrip: () => ipcRenderer.send("pill-close-strip"),

  onStripStateChange: (cb) => ipcRenderer.on("strip-state-changed", (_, data) => cb(data)),

  onStripMicActive: (cb) => ipcRenderer.on('pill-strip-mic-active', () => cb()),
  onStripMicIdle:   (cb) => ipcRenderer.on('pill-strip-mic-idle',   () => cb()),
  onAudioLevel:     (cb) => ipcRenderer.on('pill-audio-level', (_, level) => cb(level)),
  stripRelayStop:   () => ipcRenderer.send('strip-relay-mic-stop'),
  stripRelayCancel: () => ipcRenderer.send('strip-relay-mic-cancel'),

  onAppContext: (cb) => ipcRenderer.on("pill-app-context", (_, data) => cb(data)),
  onPillStatus: (cb) => ipcRenderer.on("pill-status", (_, data) => cb(data)),
  onPillBusyEnd: (cb) => ipcRenderer.on("pill-busy-end", () => cb()),
  setBusyWidth: (w) => ipcRenderer.send("pill-busy-width", w),
  reportRung: (rung, w, h, live, ms, cut, mode) => ipcRenderer.send("pill-rung", { rung, w, h, live: !!live, ms: Number.isFinite(ms) ? ms : null, cut: !!cut, mode: mode === 'command' ? 'command' : null }),

  onPillNotify: (cb) => ipcRenderer.on("pill-notify", (_, data) => cb(data)),
  notifyAction: (id, action) => ipcRenderer.send("pill-notify-action", { id, action }),

  showInShade: (item) => ipcRenderer.invoke('shade:show', item),

  onShade: (cb) => ipcRenderer.on("strip-shade", (_, v) => cb(v || {})),
  shadeHeight: (h) => ipcRenderer.send("shade:height", h),
  shadeDone: () => ipcRenderer.send("shade:done"),
  notifyTrace: (d) => ipcRenderer.send("pill-notify-trace", d),


  onIndentChanged: (cb) => ipcRenderer.on("dictation-indent-changed", (_, data) => cb(data)),

  onEscapeCancel: (cb) => ipcRenderer.on("pill-cancel-via-escape", () => cb()),

  onDictationRestore: (cb) => ipcRenderer.on("dictation-restore", (_, data) => cb(data || {})),

  reportPillListening: (v) => ipcRenderer.send("floating-pill-listening", !!v),
  reportPillBusy: (v) => ipcRenderer.send("floating-pill-busy", !!v),
  armEscapeGuard:    () => ipcRenderer.send("escape-guard:arm"),
  disarmEscapeGuard: () => ipcRenderer.send("escape-guard:disarm"),

  onMeetingBlocked: (cb) => ipcRenderer.on("pill-meeting-blocked", () => cb()),
  onMeetingLevel,
  onMeetingRecordingChanged,
  onMeetingFinished,
  onMeetingCapWarning: (cb) => ipcRenderer.on('meeting:cap-warning', (_, data) => cb(data)),

  meetingRendererLog,
  meetingStop,
  meetingStats,
  meetingIsRecording,
  openMeeting,
});
