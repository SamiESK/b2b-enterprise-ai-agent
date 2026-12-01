const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  // A company's own app (ADR 0037): sign in by an emailed code, a license key
  // for an app not built for one company, and the organization's people.
  brandActivate:      (key) => ipcRenderer.invoke("brand:activate", key),
  entSignInStart:     (email) => ipcRenderer.invoke("auth:ent-start", { email }),
  entSignInVerify:    (email, code) => ipcRenderer.invoke("auth:ent-verify", { email, code }),
  // "Continue with Microsoft" (ADR 0043): { microsoft } whether it is offered,
  // then the sign-in itself, the typed email offered to Microsoft as the account.
  entSignInOptions:   () => ipcRenderer.invoke("auth:ent-options"),
  entSignInMicrosoft: (email) => ipcRenderer.invoke("auth:ent-microsoft", { email }),
  entMe:              () => ipcRenderer.invoke("enterprise:me"),
  entPeople:          () => ipcRenderer.invoke("enterprise:people"),
  entInvite:          (emails, role) => ipcRenderer.invoke("enterprise:invite", emails, role),
  entResendInvite:    (id) => ipcRenderer.invoke("enterprise:resend", id),
  entRevokeInvite:    (id) => ipcRenderer.invoke("enterprise:revoke", id),
  entSetRole:         (userId, role) => ipcRenderer.invoke("enterprise:set-role", userId, role),
  entRemoveMember:    (userId) => ipcRenderer.invoke("enterprise:remove", userId),
  entSetDomainJoin:   (on) => ipcRenderer.invoke("enterprise:domain-join", on),
  // What the admins decide for everyone (ADR 0037, addendum 2026-11-06).
  entPolicies:        () => ipcRenderer.invoke("enterprise:policies"),
  entSetPolicies:     (patch) => ipcRenderer.invoke("enterprise:policies-set", patch),
  // What THIS person gets: { active, screenContext: { on, locked }, magicDot, runningApps }.
  companyPolicyGet:   () => ipcRenderer.invoke("company-policy:get"),
  companyPolicySetMine: (key, on) => ipcRenderer.invoke("company-policy:set-mine", key, on),
  onCompanyPolicyChanged: (cb) => { const h = (_e, snap) => cb(snap); ipcRenderer.on("company-policy:changed", h); return () => ipcRenderer.removeListener("company-policy:changed", h); },
  // Admin › AI models & keys (its admins): a key per provider, a model per
  // task, a monthly budget. Each answers with the whole page.
  entAi:              () => ipcRenderer.invoke("enterprise:ai"),
  entAiSetKey:        (provider, input) => ipcRenderer.invoke("enterprise:ai-key-set", provider, input),
  entAiCheckKey:      (provider) => ipcRenderer.invoke("enterprise:ai-key-check", provider),
  entAiRemoveKey:     (provider) => ipcRenderer.invoke("enterprise:ai-key-remove", provider),
  entAiSetModels:     (input) => ipcRenderer.invoke("enterprise:ai-models", input),
  entAiSetBudget:     (input) => ipcRenderer.invoke("enterprise:ai-budget", input),
  // Admin › Activity (its admins): details of requests, never what anyone asked.
  entActivity:         (input) => ipcRenderer.invoke("enterprise:activity", input),
  entActivityPeople:   (input) => ipcRenderer.invoke("enterprise:activity-people", input),
  entActivityRequests: (input) => ipcRenderer.invoke("enterprise:activity-requests", input),
  entActivityChanges:  (input) => ipcRenderer.invoke("enterprise:activity-changes", input),
  entActivityExport:   (input) => ipcRenderer.invoke("enterprise:activity-export", input),
  // The organization's own data sources (MCP servers, ADR 0040).
  entMcpList:         () => ipcRenderer.invoke("enterprise:mcp-list"),
  entMcpAdd:          (input) => ipcRenderer.invoke("enterprise:mcp-add", input),
  entMcpSignIn:       (id) => ipcRenderer.invoke("enterprise:mcp-sign-in", id),
  entMcpUpdate:       (id, patch) => ipcRenderer.invoke("enterprise:mcp-update", id, patch),
  entMcpRefresh:      (id) => ipcRenderer.invoke("enterprise:mcp-refresh", id),
  entMcpRemove:       (id) => ipcRenderer.invoke("enterprise:mcp-remove", id),
  entMcpDisconnect:   (id) => ipcRenderer.invoke("enterprise:mcp-disconnect", id),
  onEntMcpUpdated:    (cb) => ipcRenderer.on("org-mcp-updated", (_, d) => cb(d)),
  onEntMcpError:      (cb) => ipcRenderer.on("org-mcp-error", (_, d) => cb(d)),
  // Microsoft 365 (ADR 0043, addendum 2026-11-08): the company's own Microsoft
  // app. Everyone: whether it is set up; its admins: save its three values
  // ({ clientId, tenantId, secret }, checked with Microsoft) or remove it.
  entMicrosoft:       () => ipcRenderer.invoke("enterprise:microsoft"),
  entMicrosoftSave:   (app) => ipcRenderer.invoke("enterprise:microsoft-save", app),
  entMicrosoftRemove: () => ipcRenderer.invoke("enterprise:microsoft-remove"),

  // Native clipboard via the main process. navigator.clipboard.writeText is
  // refused by Chromium whenever the overlay window isn't focused, so every
  // in-app Copy button must go through this instead.
  copyToClipboard: (text) => ipcRenderer.send("strip:copy-to-clipboard", text),
  getDailyBrief: () => ipcRenderer.invoke("daily-brief:get"),
  getSettings: () => ipcRenderer.invoke("get-settings"),
  saveSettings: (settings) => ipcRenderer.invoke("save-settings", settings),
  completeOnboarding: (data) => ipcRenderer.invoke("complete-onboarding", data),
  getOnboardingStatus: () => ipcRenderer.invoke("onboarding:get-status"),
  getAboutChoices: () => ipcRenderer.invoke("onboarding:about-choices"),
  saveAboutYou: (answers) => ipcRenderer.invoke("onboarding:save-about", answers),
  checkPermissions: () => ipcRenderer.invoke("check-permissions"),
  requestMicPermission: () => ipcRenderer.invoke("request-mic-permission"),
  requestAccessibilityPermission: () => ipcRenderer.invoke("request-accessibility-permission"),
  requestScreenRecordingPermission: () => ipcRenderer.invoke("request-screen-recording-permission"),
  requestFullDiskAccess: () => ipcRenderer.invoke("request-full-disk-access"),
  requestSpeechPermission: () => ipcRenderer.invoke("request-speech-permission"),
  requestAutomationPermission: (targetKey) => ipcRenderer.invoke("request-automation-permission", targetKey),
  openPrivacyPane: (pane) => ipcRenderer.invoke("open-privacy-pane", pane),
  screenGrantFresh: () => ipcRenderer.invoke("permissions:screen-fresh"),
  screenReopenNeeded: () => ipcRenderer.invoke("permissions:screen-reopen-needed"),
  permissionsDone: (kind) => ipcRenderer.invoke("permissions:done", kind),
  chromeJsAeHelp: () => ipcRenderer.invoke("chrome-jsae-help"),
  safariJsAeHelp: () => ipcRenderer.invoke("safari-jsae-help"),
  setPermissionsPending: (pending) => ipcRenderer.invoke("set-permissions-pending", pending),
  getPermissionsPending: () => ipcRenderer.invoke("get-permissions-pending"),
  relaunchApp: () => ipcRenderer.invoke("relaunch-app"),
  getClipboard: () => ipcRenderer.invoke("get-clipboard"),
  hideWindow: () => ipcRenderer.invoke("hide-window"),
  minimizeWindow: () => ipcRenderer.invoke("minimize-window"),
  // Edge/corner resize handles (src/overlay/window-resize.js): begin captures
  // the bounds, move applies screen-space deltas to them, end clears.
  windowResizeBegin: (edge)   => ipcRenderer.send("window-resize-begin", edge),
  windowResizeMove:  (dx, dy) => ipcRenderer.send("window-resize-move", dx, dy),
  windowResizeEnd:   ()       => ipcRenderer.send("window-resize-end"),
  maximizeWindow: () => ipcRenderer.invoke("maximize-window"),
  closeWindow: () => ipcRenderer.invoke("close-window"),
  onboardingMinimize: () => ipcRenderer.invoke("onboarding:minimize"),
  onboardingMaximize: () => ipcRenderer.invoke("onboarding:maximize"),
  onboardingClose:    () => ipcRenderer.invoke("onboarding:close"),
  // Main forwards the real command/dictation hotkey here while the tour is open
  // so the user can press their hotkey to advance the demo (which is 'command'
  // or 'dictation').
  onOnboardingHotkey: (cb) => ipcRenderer.on("onboarding:hotkey", (_, which) => cb(which)),
  // The key coming up, for a hotkey no page sees go up: Fn (🌐), from main's
  // watch of it (lib/fnKey.js).
  onOnboardingHotkeyRelease: (cb) => ipcRenderer.on("onboarding:hotkey-up", (_, which) => cb(which)),
  onActivated: (cb) => ipcRenderer.on("activated", (_, data) => cb(data)),
  // ── Auto-update ──
  getAppVersion:     () => ipcRenderer.invoke("get-app-version"),
  getServerHealth: () => ipcRenderer.invoke("get-server-health"),
  checkForUpdate:    () => ipcRenderer.invoke("update:check"),
  onUpdateNone:      (cb) => ipcRenderer.on("update:none",       (_, d) => cb(d)),
  onUpdateManual:    (cb) => ipcRenderer.on("update:manual",     (_, d) => cb(d)),
  getUpdateState:    () => ipcRenderer.invoke("update:get-state"),
  downloadUpdate:    () => ipcRenderer.invoke("update:download"),
  installUpdate:     () => ipcRenderer.invoke("update:install"),
  onUpdateAvailable:  (cb) => ipcRenderer.on("update:available",  (_, d) => cb(d)),
  onUpdateProgress:   (cb) => ipcRenderer.on("update:progress",   (_, d) => cb(d)),
  onUpdateDownloaded: (cb) => ipcRenderer.on("update:downloaded", (_, d) => cb(d)),
  onUpdateError:      (cb) => ipcRenderer.on("update:error",      (_, d) => cb(d)),
  onStripMicActive: (cb) => ipcRenderer.on('strip-mic-active', () => cb()),
  onStripMicIdle:   (cb) => ipcRenderer.on('strip-mic-idle',   () => cb()),
  overlayMicStarted: () => ipcRenderer.send('overlay:mic-started'),
  overlayMicStopped: () => ipcRenderer.send('overlay:mic-stopped'),
  // A capture that FAILED on permission is ground truth even when main's own
  // status query disagrees — same channel the strip uses, so the user gets one
  // explainer rather than a mic button that silently does nothing.
  micPermissionDenied: () => ipcRenderer.send('mic-permission-denied'),
  onOpenSettings: (cb) => ipcRenderer.on("open-settings", () => cb()),
  onNavigateToView: (cb) => ipcRenderer.on("navigate-to-view", (_, viewId) => cb(viewId)),
  onOpenMeeting: (cb) => ipcRenderer.on("open-meeting", (_, meetingId) => cb(meetingId)),
  onOpenNote: (cb) => ipcRenderer.on("open-note", (_, noteId) => cb(noteId)),
  startDrag: (dx, dy) => ipcRenderer.send("window-drag", { dx, dy }),
  onDictationStart: (cb) => ipcRenderer.on("dictation-start", () => cb()),
  // Live dictation on/off for the main window's in-app surfaces (Notes). The
  // line above listens on a channel nothing has ever sent; this one carries the
  // state main actually has (lib/dictationState.js).
  onDictationState: (cb) => ipcRenderer.on("dictation:state", (_, data) => cb(data)),
  // Live mic level while dictating (from the strip window, relayed by main),
  // so the notes waveform can react to volume instead of animating blind.
  onDictationLevel: (cb) => ipcRenderer.on("dictation:level", (_, lvl) => cb(lvl)),
  onTriggerFollowUp: (cb) => ipcRenderer.on("trigger-follow-up", () => cb()),
  sendDictationResult: (text) => ipcRenderer.send("dictation-result", { text }),
  processCommand: (payload) => ipcRenderer.invoke("process-command", payload),
  transcribeAudio: (audioBuffer, mimeType) =>
    ipcRenderer.invoke("transcribe-audio", { audio: audioBuffer, mimeType }),
  synthesizeSpeech: (text) => ipcRenderer.invoke("synthesize-speech", { text }),
  replaceSelection: (text) => ipcRenderer.send("replace-selection", { text }),
  onDictationTranscript: (cb) =>
    ipcRenderer.on("dictation-transcript", (_, data) => cb(data)),
  // Typed commands/chats (strip + overlay) recorded for Insights stats.
  onCommandRecorded: (cb) =>
    ipcRenderer.on("command-recorded", (_, data) => cb(data)),
  onDictationResult: (cb) =>
    ipcRenderer.on("dictation-result", (_, data) => cb(data)),
  onOverlayActivated: (cb) => ipcRenderer.on("overlay-activated", () => cb()),
  beginShortcutCapture: () => ipcRenderer.send("shortcut-capture-begin"),
  endShortcutCapture: () => ipcRenderer.send("shortcut-capture-end"),
  validateShortcut: (target, value) => ipcRenderer.invoke("shortcuts:validate", { target, value }),
  onShortcutMouseCapture: (cb) => ipcRenderer.on("shortcut-mouse-capture", (_, data) => cb(data)),
  // The Fn (🌐) key while a shortcut is recorded ({ down }), from main's watch
  // of it (lib/fnKey.js): no page sees that key itself.
  onShortcutFnCapture: (cb) => ipcRenderer.on("shortcut-fn-capture", (_, data) => cb(data || {})),

  // ── Mini Strip settings ──
  getStripSettings: () => ipcRenderer.invoke("get-strip-settings"),
  saveStripSettings: (settings) => ipcRenderer.invoke("save-strip-settings", settings),
  // Mini-strip size. setStripScale fires live while the slider is dragged
  // (pass preview:true to open the strip so the change is visible); it returns
  // the clamped scale actually applied.
  setStripScale: (scale, preview, commit) => ipcRenderer.invoke("strip:set-scale", { scale, preview, commit }),
  // One-way, for the live ticks of a drag — see preload-strip.js and the
  // handler in ipc/settings.js.
  setStripScaleLive: (scale) => ipcRenderer.send("strip:set-scale-live", { scale }),
  // Glass tint alpha, 0..1 — repaints the overlay AND the strip. One-way: a
  // drag needs no answer, and waiting for one would cap it at IPC latency.
  setGlassTintLive: (alpha) => ipcRenderer.send("glass:set-tint-live", { alpha }),
  // macOS only in practice: there the shade is a CSS colour, so main pushes the
  // computed `rgba(...)` back and the renderer sets it on --bg-base. Windows
  // repaints at the compositor and never sends this.
  onGlassTintCss: (cb) => ipcRenderer.on("glass:tint-css", (_, d) => cb(d)),
  getStripScale: () => ipcRenderer.invoke("strip:get-scale"),
  // Interface size for this window. 'auto' sizes it from the display (a 34"
  // ultrawide or 42" 4K renders CSS px physically tiny); a number pins it.
  setUiScale: (mode) => ipcRenderer.invoke("ui:set-scale", { mode }),
  getUiScale: () => ipcRenderer.invoke("ui:get-scale"),
  pushThemeToStrip: (theme) =>
    ipcRenderer.send("push-theme-to-strip", { theme }),
  // Also save theme to electron-store (already done inside push-theme-to-strip handler)
  onThemeChanged: (cb) =>
    ipcRenderer.on("theme-changed", (_, theme) => cb(theme)),
  onVoiceModeSwitched: (cb) =>
    ipcRenderer.on("mode-switched", (_, data) => cb(data.mode)),

  // Continue an imported conversation — loads it into QuickMind's follow-up context
  continueImportedConversation: (data) =>
    ipcRenderer.send("continue-imported-conversation", data),
  setAlwaysShowStrip: (enabled) => ipcRenderer.send("set-always-show-strip", { enabled }),

  // Chat history (AI conversations from floating pill / strip)
  getChatHistory: () => ipcRenderer.invoke("get-chat-history"),
  // Insights: the icons of the apps on its lists, by name (ipc/insightsIcons.js).
  insightsAppIcons: (names) => ipcRenderer.invoke("insights:app-icons", names),
  deleteHistoryEntry: (payload) => ipcRenderer.invoke("delete-history-entry", payload),
  clearChatHistory: () => ipcRenderer.invoke("clear-chat-history"),
  clearAllData: () => ipcRenderer.invoke("clear-all-data"),
  wipeAllData:  () => ipcRenderer.invoke("wipe-all-data"),
  onChatHistoryUpdated: (cb) => ipcRenderer.on("chat-history-updated", () => cb()),

  // Global memory
  getMemories:       ()   => ipcRenderer.invoke("memory:get"),
  deleteMemory:      (id) => ipcRenderer.invoke("memory:delete", { id }),
  updateMemory:      (id, content) => ipcRenderer.invoke("memory:update", { id, content }),
  clearMemories:     ()   => ipcRenderer.invoke("memory:clear"),
  getMemoryGraph:    ()   => ipcRenderer.invoke("memory:graph"),

  // Snippets
  getSnippets:   ()                    => ipcRenderer.invoke("snippets:get"),
  addSnippet:    (trigger, expansion)  => ipcRenderer.invoke("snippets:add", { trigger, expansion }),
  deleteSnippet: (id)                  => ipcRenderer.invoke("snippets:delete", { id }),

  // Notes
  getNotes:     ()                => ipcRenderer.invoke("notes:get"),
  createNote:   (title, body)     => ipcRenderer.invoke("notes:create", { title, body }),
  updateNote:   (id, title, body, base) => ipcRenderer.invoke("notes:update", { id, title, body, base }),
  deleteNote:   (id)              => ipcRenderer.invoke("notes:delete", { id }),
  // A transform on the note (or the part selected), the way QuickDot runs one
  // on a selection (ipc/notes.js runTransform, lib/transformCommand.js).
  notesTransform: (instruction, text) => ipcRenderer.invoke("notes:transform", { instruction, text }),
  // Every note change from anywhere (strip editor, AI action, wipe) — ipc/notes.js
  onNotesUpdated: (cb) => ipcRenderer.on("notes-updated", (_, evt) => cb(evt)),
  // Main asks before quit / sign-out; the renderer flushes and answers with the token.
  onNotesFlush: (cb) => ipcRenderer.on("notes:flush", (_, data) => cb(data)),
  notesFlushed: (token) => ipcRenderer.send("notes:flushed", token),

  // Dictionary
  getDictionary:        ()     => ipcRenderer.invoke("dictionary:get"),
  addDictionaryWord:    (word, soundsLike) => ipcRenderer.invoke("dictionary:add", { word, soundsLike }),
  deleteDictionaryWord: (id)   => ipcRenderer.invoke("dictionary:delete", { id }),
  onDictionaryChanged:  (cb)   => ipcRenderer.on("dictionary-changed", () => cb()),

  // Imported conversations
  importConversations: () => ipcRenderer.invoke("import-conversations"),
  getImportedConversations: () => ipcRenderer.invoke("get-imported-conversations"),
  getConversationMessages: (payload) => ipcRenderer.invoke("get-conversation-messages", payload),
  deleteImportedConversation: (payload) => ipcRenderer.invoke("delete-imported-conversation", payload),
  loadConversationAsActive: (payload) => ipcRenderer.send("load-conversation-as-active", payload),

  // Sync localStorage-imported conversations into electron-store so the mini-strip can read them
  syncLocalConversations: (conversations) => ipcRenderer.send("sync-local-conversations", { conversations }),
  // Sync imported conversations to server DB + trigger memory extraction
  syncImportedToServer: (conversations) => ipcRenderer.invoke("sync-imported-to-server", { conversations }),
  // Receive real-time list updates pushed from main (e.g. when mini-strip deletes a conversation)
  onImportedConversationsUpdated: (cb) =>
    ipcRenderer.on("imported-conversations-updated", (_, convos) => cb(convos)),
  onConversationActivated: (cb) =>
    ipcRenderer.on("conversation-activated", (_, data) => cb(data)),
  // Main tells the overlay to scrub a deleted conversation from localStorage
  onRemoveLocalConversation: (cb) =>
    ipcRenderer.on("remove-local-conversation", (_, data) => cb(data)),

  // ── Auth0 ──
  authSignup: (name, email, password) => ipcRenderer.invoke("auth:signup", { name, email, password }),
  authVerifyOtp: (email, token) => ipcRenderer.invoke("auth:verify-otp", { email, token }),
  authResendOtp: (email) => ipcRenderer.invoke("auth:resend-otp", { email }),
  authForgotPassword: (email) => ipcRenderer.invoke("auth:forgot-password", { email }),
  authResetPassword: (email, code, password) => ipcRenderer.invoke("auth:reset-password", { email, code, password }),
  // remember: the sign-in screen's "Remember me" (false = until QuickMind quits)
  authLogin: (email, password, remember) => ipcRenderer.invoke("auth:login", { email, password, remember }),
  // Two-step verification (ADR 0010) — sign-in side
  authMfaPending: () => ipcRenderer.invoke("auth:mfa-pending"),
  authMfaVerify:  (code) => ipcRenderer.invoke("auth:mfa-verify", { code }),
  authMfaRecover: (code) => ipcRenderer.invoke("auth:mfa-recover", { code }),
  // — Profile → Security side
  mfaStatus:          ()                 => ipcRenderer.invoke("auth:mfa-status"),
  mfaEnroll:          ()                 => ipcRenderer.invoke("auth:mfa-enroll"),
  mfaEnrollVerify:    (factorId, code)   => ipcRenderer.invoke("auth:mfa-enroll-verify", { factorId, code }),
  mfaEnrollCancel:    (factorId)         => ipcRenderer.invoke("auth:mfa-enroll-cancel", { factorId }),
  mfaDisable:         (code)             => ipcRenderer.invoke("auth:mfa-disable", { code }),
  mfaRegenerateCodes: ()                 => ipcRenderer.invoke("auth:mfa-regenerate-codes"),
  authSocial: (provider, remember) => ipcRenderer.invoke("auth:social", provider, remember),
  getAuthUser: () => ipcRenderer.invoke("auth:get-user"),
  // Fired when the signed-in user record changes (e.g. avatar fetched from the
  // cloud after sign-in, or photo updated). Lets the UI refresh without a restart.
  onAuthUserChanged: (cb) => ipcRenderer.on("auth-user-changed", (_, user) => cb(user)),
  updateProfile:   (data) => ipcRenderer.invoke("auth:update-profile", data),
  changePassword:  (data) => ipcRenderer.invoke("auth:change-password", data),
  pickAvatar:      ()     => ipcRenderer.invoke("auth:pick-avatar"),
  deleteAccount:   ()     => ipcRenderer.invoke("auth:delete-account"),
  authLogout: () => ipcRenderer.invoke("auth:logout"),

  // Fired on logout / user switch — renderer must wipe its localStorage user data
  onClearUserData: (cb) => ipcRenderer.on("clear-user-data", () => cb()),
  onSettingsUpdated: (cb) => ipcRenderer.on("settings-updated", () => cb()),
  onWritingRulesChanged: (cb) => ipcRenderer.on("writing-rules-changed", () => cb()),
  onMagicDotChanged: (cb) => ipcRenderer.on("settings:magic-dot-changed", (_, val) => cb(val)),

  // Per-user data (stats, favs, mic device) — synced to Supabase per user
  syncUserData:    (patch) => ipcRenderer.invoke("user-data:sync", patch),
  loadUserData:    ()      => ipcRenderer.invoke("user-data:load"),
  onUserDataLoaded:(cb)    => ipcRenderer.on("user-data-loaded", (_, data) => cb(data)),

  // Support tickets
  submitTicket: (issueType, description) => ipcRenderer.invoke("tickets:submit", { issueType, description }),
  getTickets:   ()                        => ipcRenderer.invoke("tickets:get"),

  // Subscription / plan
  getSubscription: ()                     => ipcRenderer.invoke("subscription:get"),
  // The user's own AI key (ADR 0022) — Settings → AI Model
  aiKeysGet:       ()                     => ipcRenderer.invoke("aikeys:get"),
  aiKeysSave:      (provider, apiKey, workspaceId) => ipcRenderer.invoke("aikeys:save", { provider, apiKey, workspaceId }),
  aiKeysCheck:     (provider)             => ipcRenderer.invoke("aikeys:check", provider),
  aiKeysSetActive: (provider, acknowledgeTraining) => ipcRenderer.invoke("aikeys:active", { provider, acknowledgeTraining }),
  aiKeysRemove:    (provider)             => ipcRenderer.invoke("aikeys:remove", provider),
  aiKeysOpen:      (provider, page)       => ipcRenderer.invoke("aikeys:open", { provider, page }),
  // Billing (Stripe) — opens hosted Checkout / Customer Portal in the browser
  startTopup:      (pack)                 => ipcRenderer.invoke("billing:topup", pack),
  openBillingPortal: (flow)               => ipcRenderer.invoke("billing:portal", flow),
  getBillingDetails: ()                   => ipcRenderer.invoke("billing:details"),
  changePlan:      (plan, now)            => ipcRenderer.invoke("billing:change", { plan, now: now === true }),

  // Reminders
  getReminders:     ()                                       => ipcRenderer.invoke("reminders:list"),
  createReminder:   (title, body, remindAt, conversationId)  => ipcRenderer.invoke("reminders:create", { title, body, remindAt, conversationId }),
  dismissReminder:  (id)                                     => ipcRenderer.invoke("reminders:dismiss", { id }),   // archive
  markReminderRead: (id)                                     => ipcRenderer.invoke("reminders:read", { id }),      // seen; stays in the bell
  markAllRemindersRead: ()                                   => ipcRenderer.invoke("reminders:read-all"),
  archiveAllReminders:  ()                                   => ipcRenderer.invoke("reminders:archive-all"),
  deleteReminder:   (id)                                     => ipcRenderer.invoke("reminders:delete", { id }),
  clearReminders:   ()                                       => ipcRenderer.invoke("reminders:clear"),
  onReminderFired:  (cb)                                     => ipcRenderer.on("reminder:fired", (_, data) => cb(data)),

  // Scheduled tasks (ADR 0023) — ipc/tasks.js. Each call answers { ok, data } or
  // { ok:false, code, error } with the server's own sentence.
  tasksList:   (opts)      => ipcRenderer.invoke("tasks:list", opts),
  tasksGet:    (id)        => ipcRenderer.invoke("tasks:get", id),
  tasksCreate: (payload)   => ipcRenderer.invoke("tasks:create", payload),
  tasksUpdate: (id, patch) => ipcRenderer.invoke("tasks:update", { id, patch }),
  tasksStop:   (id)        => ipcRenderer.invoke("tasks:stop", id),
  tasksRun:    (id)        => ipcRenderer.invoke("tasks:run", id),
  tasksSeen:   (id)        => ipcRenderer.invoke("tasks:seen", id),
  tasksPoke:   ()          => ipcRenderer.send("tasks:poke"),
  onOpenTask:     (cb) => ipcRenderer.on("tasks:open", (_, id) => cb(id)),
  onTasksChanged: (cb) => ipcRenderer.on("tasks:changed", (_, data) => cb(data)),
  onOverlayChatTaskAction: (cb) => ipcRenderer.on("overlay-chat:task-action", (_, data) => cb(data)),

  // A microphone connected (src/overlay/microphone.js → ipc/micWatch.js).
  micConnected:      (p)  => ipcRenderer.send("mic:connected", p),
  micDevicesChanged: ()   => ipcRenderer.send("mic:devices-changed"),
  onMicSwitch:       (cb) => ipcRenderer.on("mic:switch", (_, d) => cb(d)),
  onMicDeclined:     (cb) => ipcRenderer.on("mic:declined", (_, d) => cb(d)),

  // ── Native acrylic notification window ──
  notifWindowRender:   (payload) => ipcRenderer.send("notif:render", payload),   // open/re-render
  notifWindowProgress: (data)    => ipcRenderer.send("notif:progress", data),    // lightweight progress patch
  notifWindowClose:    ()        => ipcRenderer.send("notif:close"),
  onNotifAction:       (cb)      => ipcRenderer.on("notif:action", (_, p) => cb(p)),   // row/button clicked in the window
  onNotifClosed:       (cb)      => ipcRenderer.on("notif:closed", () => cb()),         // window dismissed

  // ── Native acrylic Transforms menu (Notes editor) — ipc/transformsWindow.js ──
  transformsMenuOpen:  (payload) => ipcRenderer.send("xform:open", payload),    // { anchorRel }
  transformsMenuClose: ()        => ipcRenderer.send("xform:close"),
  onTransformsAction:  (cb)      => ipcRenderer.on("xform:action", (_, p) => cb(p)),  // { action:'transform', transform }
  onTransformsClosed:  (cb)      => ipcRenderer.on("xform:closed", () => cb()),

  // ── The account menu's glass window (the photo beside the bell) — ipc/accountWindow.js ──
  accountMenuRender:   (payload) => ipcRenderer.send("acct:render", payload),   // { anchorRel, html }: open or re-render
  accountMenuClose:    ()        => ipcRenderer.send("acct:close"),
  onAccountMenuAction: (cb)      => ipcRenderer.on("acct:action", (_, p) => cb(p)),   // a click in the menu
  onAccountMenuClosed: (cb)      => ipcRenderer.on("acct:closed", () => cb()),         // it went away by itself

  // Overlay chat streaming
  overlayChatSend:   (text, fileContext, selectedApps, meetingContext, screenCtx) => ipcRenderer.send('overlay-chat:send', { text, fileContext, selectedApps, meetingContext, screenCtx }),
  overlayChatAttach: () => ipcRenderer.invoke('overlay-chat:attach'),
  overlayChatCancel: ()     => ipcRenderer.send('overlay-chat:cancel'),
  // The rest of the latest answer, which reached its length limit (ipc/conversations.js).
  overlayChatContinue: ()   => ipcRenderer.send('overlay-chat:continue'),
  overlayChatNew:    ()     => ipcRenderer.send('overlay-chat:new'),
  // conversationId: continue THAT thread (a task's chat, ADR 0023); omitted,
  // the thread id stays as it was.
  overlayChatResume: (msgs, conversationId) => ipcRenderer.send('overlay-chat:resume', conversationId ? { msgs, conversationId } : msgs),

  // Context picker (open apps, browser tabs, meetings, file parsing)
  getRecentApps:  () => ipcRenderer.invoke('app-context:get-recent-apps'),
  getOpenApps:    () => ipcRenderer.invoke('app-context:get-open-apps'),
  getBrowserTabs: (appName, hwnd, exePath) => ipcRenderer.invoke('app-context:get-browser-tabs', { appName, hwnd, exePath }),
  openFilePicker:  () => ipcRenderer.invoke('open-file-picker'),
  parseFile:       (filePath) => ipcRenderer.invoke('parse-file', { filePath }),
  downloadFile:    (filename, base64, opts) => ipcRenderer.invoke('file:download', { filename, base64, silent: !!(opts && opts.silent) }),

  // Insights → Share: the card as PNG bytes (ipc/share.js). The share menu is the Mac's.
  shareCopyImage: (png)           => ipcRenderer.invoke('share:copy-image', png),
  shareSaveImage: (png, name)     => ipcRenderer.invoke('share:save-image', png, name),
  shareMenu:      (png, name, at) => ipcRenderer.invoke('share:menu', png, name, at),

  // Native acrylic Memory dock window (search + 3D Map/List toggle)
  openMemoryDock:        (payload) => ipcRenderer.send('memory-dock:open', payload),
  repositionMemoryDock:  (rect)    => ipcRenderer.send('memory-dock:reposition', rect),
  closeMemoryDock:       ()        => ipcRenderer.send('memory-dock:close'),
  onMemoryDockSearch:    (cb) => ipcRenderer.on('memory-dock:search', (_e, q) => cb(q)),
  onMemoryDockView:      (cb) => ipcRenderer.on('memory-dock:view',   (_e, v) => cb(v)),

  // Native acrylic Memory detail panel window
  openMemoryDetail:        (payload) => ipcRenderer.send('memory-detail:open', payload),
  repositionMemoryDetail:  (rect)    => ipcRenderer.send('memory-detail:reposition', rect),
  closeMemoryDetail:       ()        => ipcRenderer.send('memory-detail:close'),
  onMemoryDetailClosed:      (cb) => ipcRenderer.on('memory-detail:closed', () => cb()),
  onMemoryDetailForget:      (cb) => ipcRenderer.on('memory-detail:forget', () => cb()),
  onMemoryDetailOpenRelated: (cb) => ipcRenderer.on('memory-detail:open-related', (_e, id) => cb(id)),
  onMemoryDetailHoverRelated: (cb) => ipcRenderer.on('memory-detail:hover-related', (_e, id) => cb(id)),

  // Native acrylic context-picker window (shared controller; same as the strip)
  openContextPicker:         (payload) => ipcRenderer.send('context-picker:open', payload),
  onContextPickerApply:      (cb) => ipcRenderer.on('context-picker:apply', (_e, p) => cb(p)),
  onContextPickerClosed:     (cb) => ipcRenderer.on('context-picker:closed', () => cb()),
  onContextPickerUploadFile: (cb) => ipcRenderer.on('context-picker:upload-file', () => cb()),
  regenFile:       (spec)            => ipcRenderer.invoke('file:regen-from-spec', spec),
  saveToDrive:     (payload)         => ipcRenderer.invoke('google-drive:save', payload),
  showInFolder:    (path)            => ipcRenderer.invoke('file:show-in-folder', path),
  onFileReady:     (cb) => ipcRenderer.on('overlay-chat:file-ready', (_, file) => cb(file)),
  onNoteAction:    (cb) => ipcRenderer.on('overlay-chat:note-action', (_, data) => cb(data)),
  onRuleAction:    (cb) => ipcRenderer.on('overlay-chat:rule-action', (_, data) => cb(data)),
  onReminderAction:(cb) => ipcRenderer.on('overlay-chat:reminder-action', (_, data) => cb(data)),
  onActionPending: (cb) => ipcRenderer.on('overlay-chat:action-pending', (_, data) => cb(data)),
  // How a QuickMind Assistant run ended (ADR 0025; ipc/assistant.js).
  onAssistantResult: (cb) => ipcRenderer.on('overlay-chat:assistant-result', (_, data) => cb(data)),
  // A QuickMind Assistant run in this chat (ADR 0025): its steps, questions
  // and confirmations, and the user's answers. Main takes an answer only from
  // the window the run is in (ipc/assistant.js).
  onAssistantEvent: (cb) => ipcRenderer.on('overlay-chat:assistant-event', (_, ev) => cb(ev)),
  assistantAnswer:  (id, payload) => ipcRenderer.send('assistant:answer', { ...(payload || {}), id }),
  assistantConfirm: (id, payload) => ipcRenderer.send('assistant:confirm-result', { ...(payload || {}), id }),
  assistantActivity: () => ipcRenderer.send('assistant:activity'),
  assistantStop:    () => ipcRenderer.send('assistant:stop'),
  assistantSpeak:   (text) => ipcRenderer.invoke('assistant:speak', { text }),
  assistantTranscribe: (audio, mimeType, hints) => ipcRenderer.invoke('assistant:transcribe', { audio, mimeType, hints }),
  executeAction:   (provider, action, payload) => ipcRenderer.invoke('integrations:execute-action', { provider, action, payload }),
  // Shared Screen Context toggle (synced across strip + overlay + pill)
  getScreenContext: () => ipcRenderer.invoke('screen-context:get'),
  setScreenContext: (enabled) => ipcRenderer.send('screen-context:set', enabled),
  onScreenContextChanged: (cb) => ipcRenderer.on('screen-context:changed', (_, v) => cb(v)),
  onOpenRulesTab:  (cb) => ipcRenderer.on('open-rules-tab', () => cb()),
  meetingGetList:            ()      => ipcRenderer.invoke('meeting:get-list'),
  meetingGetCount:           ()      => ipcRenderer.invoke('meeting:get-count'),
  meetingGetById:            (id)    => ipcRenderer.invoke('meeting:get-by-id', id),
  meetingDelete:             (id)    => ipcRenderer.invoke('meeting:delete', id),
  meetingExportDiagnostics:  (id, startedAt) => ipcRenderer.invoke('meeting:export-diagnostics', { id, startedAt }),
  meetingFixSpeaker:         (p)     => ipcRenderer.invoke('meeting:fix-speaker', p),
  voiceProfilesList:         ()      => ipcRenderer.invoke('voice-profiles:list'),
  voiceProfilesRemove:       (name)  => ipcRenderer.invoke('voice-profiles:remove', name),
  voiceProfilesRemoveAll:    ()      => ipcRenderer.invoke('voice-profiles:remove-all'),
  meetingCheckSupport:       ()      => ipcRenderer.invoke('meeting:check-support'),
  onLocalSetupProgress:      (cb)    => ipcRenderer.on('meeting:local-setup-progress', (_, p) => cb(p)),
  // Proactive meeting-detection prompt
  onMeetingDetected:         (cb)    => ipcRenderer.on('meeting:detected', (_, d) => cb(d)),
  meetingDetectDismiss:      (app)   => ipcRenderer.send('meeting:detect-dismissed', app),
  onMeetingToastRecord:      (cb)    => ipcRenderer.on('meeting:toast-record', () => cb()),
  meetingDisclosureAccepted: ()      => ipcRenderer.invoke('meeting:disclosure-accepted'),
  meetingAcceptDisclosure:   ()      => ipcRenderer.invoke('meeting:accept-disclosure'),
  meetingAlwaysShowDisclosure:()     => ipcRenderer.invoke('meeting:always-show-disclosure'),
  meetingDetectApp:          ()      => ipcRenderer.invoke('meeting:detect-app'),
  meetingGetSystemSource:    ()      => ipcRenderer.invoke('meeting:get-system-source'),
  meetingStart:              ()      => ipcRenderer.invoke('meeting:start'),
  meetingStop:               ()      => ipcRenderer.invoke('meeting:stop'),
  meetingStats:              ()      => ipcRenderer.invoke('meeting:stats'),
  meetingIsRecording:        ()      => ipcRenderer.invoke('meeting:is-recording'),
  meetingLiveState:          ()      => ipcRenderer.invoke('meeting:live-state'),
  meetingSendSystemChunk:    (chunk) => ipcRenderer.send('meeting:system-chunk', chunk),
  meetingSendMicChunk:       (chunk) => ipcRenderer.send('meeting:mic-chunk', chunk),
  meetingSendMicActivity:    (intervals) => ipcRenderer.send('meeting:mic-activity', intervals),
  meetingRendererLog:        (level, msg) => ipcRenderer.send('meeting:renderer-log', { level, msg }),
  onMeetingAutoStopped:      (cb)    => ipcRenderer.on('meeting:auto-stopped', (_, data) => cb(data)),
  onMeetingRecordingChanged: (cb)    => ipcRenderer.on('meeting:recording-changed', (_, data) => cb(data)),
  onMeetingFinished:         (cb)    => ipcRenderer.on('meeting:finished', (_, data) => cb(data)),
  // The meeting is recording ONE side — Screen & System Audio Recording is not
  // granted (or the capture failed). { reason, cause, permission, coached }.
  onMeetingDegraded:         (cb)    => ipcRenderer.on('meeting:degraded', (_, data) => cb(data)),
  // The transcription engine changed MID-RECORDING and this window now has to
  // feed audio differently (mac-native self-captures; whisper needs PCM from
  // here). Only sent to the window that started the meeting.
  onMeetingCaptureMode:      (cb)    => ipcRenderer.on('meeting:capture-mode', (_, data) => cb(data)),
  // What QuickMind can see of the call while it records: { text, tone, action, state, why }.
  onMeetingEyes:             (cb)    => ipcRenderer.on('meeting:eyes', (_, data) => cb(data)),
  // Main saw only digital silence from the call's audio: re-acquire it (src/shared/pcmCapture.js).
  onMeetingRestartSystemAudio: (cb)   => ipcRenderer.on('meeting:restart-system-audio', (_, data) => cb(data)),
  // Live meeting page: per-segment transcript + AI notes as they build.
  onMeetingLiveSegment:      (cb)    => ipcRenderer.on('meeting:live-segment', (_, data) => cb(data)),
  onMeetingLiveRelabel:      (cb)    => ipcRenderer.on('meeting:live-relabel', (_, data) => cb(data)),
  onMeetingLiveNotes:        (cb)    => ipcRenderer.on('meeting:live-notes', (_, data) => cb(data)),
  meetingLiveChat:           (q)     => ipcRenderer.invoke('meeting:live-chat', q),
  onMeetingLiveChatEvent:    (cb)    => ipcRenderer.on('meeting:live-chat-event', (_, data) => cb(data)),
  onAppContext:   (cb) => ipcRenderer.on('overlay-app-context', (_, data) => cb(data)),
  onOverlayChatChunk:(cb)   => ipcRenderer.on('overlay-chat:chunk', (_, d) => cb(d)),
  onOverlayChatStatus:(cb)  => ipcRenderer.on('overlay-chat:status', (_, d) => cb(d)),
  onOverlayChatPremiumExhausted:(cb) => ipcRenderer.on('overlay-chat:premium-exhausted', (_, d) => cb(d)),
  onOverlayChatStep:(cb)    => ipcRenderer.on('overlay-chat:step', (_, d) => cb(d)),
  // { cut, continuable, continued }: an answer at its length limit (server/answerContinue.js).
  onOverlayChatDone: (cb)   => ipcRenderer.on('overlay-chat:done',  (_, d) => cb(d || {})),
  onOverlayChatError:(cb)   => ipcRenderer.on('overlay-chat:error', (_, d) => cb(d)),
  onOverlayChatImages:(cb)  => ipcRenderer.on('overlay-chat:images', (_, d) => cb(d)),
  // Web citations for the answer being streamed. The main app had no channel for
  // these at all, which is why its [N] markers linked nowhere.
  onOverlayChatSources:(cb) => ipcRenderer.on('overlay-chat:sources', (_, d) => cb(d)),
  openExternalUrl: (url) => ipcRenderer.invoke('open-external-url', url),

  // Platform identifier — used by renderer to apply platform-specific CSS classes
  platform: process.platform,
  // The main window was created with Liquid Glass (macOS 26 trial, see
  // lib/liquidGlass.js). platform-detect.js reads this before the first paint.
  liquidGlass: Array.isArray(process.argv) && process.argv.includes('--qm-liquid-glass'),
  // Windows 11 main window on the strip's glass engine (lib/winMainGlass.js).
  winGlass: Array.isArray(process.argv) && process.argv.includes('--qm-win-glass'),

  // Integrations
  listIntegrations:     ()         => ipcRenderer.invoke('integrations:list'),
  connectIntegration:   (provider) => ipcRenderer.invoke('integrations:connect', { provider }),
  disconnectIntegration:(provider) => ipcRenderer.invoke('integrations:disconnect', { provider }),
  // App-bound connect completes asynchronously — main signals the result here.
  onIntegrationsUpdated:     (cb) => ipcRenderer.on('integrations-updated',      (_, d) => cb(d)),
  onIntegrationConnectError: (cb) => ipcRenderer.on('integration-connect-error', (_, d) => cb(d)),

  // MCP servers (ADR 0011)
  listMcpServers:      ()                     => ipcRenderer.invoke('mcp:list-servers'),
  addMcpServer:        (name, serverUrl)      => ipcRenderer.invoke('mcp:add-server', { name, serverUrl }),
  removeMcpServer:     (id)                   => ipcRenderer.invoke('mcp:remove-server', { id }),
  refreshMcpServerTools: (id)                 => ipcRenderer.invoke('mcp:refresh-tools', { id }),
  executeMcpToolCall:  (serverId, toolName, args) => ipcRenderer.invoke('mcp:execute-tool-call', { serverId, toolName, args }),
  onMcpServersUpdated: (cb) => ipcRenderer.on('mcp-servers-updated', (_, d) => cb(d)),
  onMcpConnectError:   (cb) => ipcRenderer.on('mcp-connect-error',   (_, d) => cb(d)),

  // QuickMind in other AI apps (ADR 0014, 0015)
  aiAppsStatus:        ()           => ipcRenderer.invoke('ai-apps:status'),
  aiAppsOpen:          (target)     => ipcRenderer.invoke('ai-apps:open', { target }),
  aiAppsCopyUrl:       ()           => ipcRenderer.invoke('ai-apps:copy-url'),
  aiAppsWebGrants:     ()           => ipcRenderer.invoke('ai-apps:web-grants'),
  aiAppsWebRevoke:     (id)         => ipcRenderer.invoke('ai-apps:web-revoke', { id }),

  // QuickDot prompts
  getQuickDotPrompts:    ()       => ipcRenderer.invoke('quickdot:get-prompts'),
  saveQuickDotPrompt:    (prompt) => ipcRenderer.invoke('quickdot:save-prompt', prompt),
  // { ok, prompts } | { ok:false, error, code }: says why a save was refused
  // (Free's cap on prompts of your own), where the plain one only gives a list.
  saveQuickDotPromptChecked: (prompt) => ipcRenderer.invoke('quickdot:save-prompt-checked', prompt),
  deleteQuickDotPrompt:  (id)     => ipcRenderer.invoke('quickdot:delete-prompt', { id }),
  resetQuickDotPrompts:  ()       => ipcRenderer.invoke('quickdot:reset-prompts'),
});