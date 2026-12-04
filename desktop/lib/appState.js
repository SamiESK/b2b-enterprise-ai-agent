'use strict';

const state = {
  mainWindow: null,
  onboardingWindow: null,
  miniStripWindow: null,
  stripPanelOpen: false,
  stripNoteIsDictationTarget: false,
  pillListening: false,
  pillBusy: false,
  pillViewMode: 'collapsed',
  stripOpenedBy: null,
  pillHiddenWhenIdle: false,
  _surfTween: null,
  _morphSeq: 0,
  _morphTimer: null,
  _morphSpec: null,
  _deferStripExpand: false,
  pillTurnSeq: 0,
  _pillBusyTurn: 0,
  _mainActivationUntil: 0,
  _spaceTransitionUntil: 0,
  _overlayUserHidden: false,
  magicDotWindow: null,
  magicDotClosedAt: 0,
  contextPickerWindow: null,
  memoryDockWindow: null,
  memoryDetailWindow: null,
  notifWindow: null,
  transformsWindow: null,
  accountWindow: null,

  floatingPillRecording: false,
  meetingRecording: false,
  stripMicRecording: false,
  stripMorphing: false,
  stripGlass: false,
  _budLifting: false,
  pillRung: null,
  _liveFrom: null,
  _liveRung: null,
  lastFocusedApp: null,
  settingsHydrated: false,
  currentAppTheme: "dark",
  isQuitting: false,

  lastConversation: [],
  lastCommandAppName: null,
  lastScreenContext: "",
  lastScreenCapture: null,
  lastHighlightText: null,
  lastContextFgSigBy: {},

  lastExternalCursorPoint: null,
  _cursorTrackInterval: null,

  lastImportedConversationMeta: null,
  lastActiveConversationId: null,

  activeAiStreamReq: null,
  activeAiStreamAborted: false,
  aiStreamAbortedTurn: 0,
  currentChatSessionId: null,
  sessionMessages: [],
  sessionStartTime: null,

  pendingScreenContext: "",
  pendingScreenContextPromise: null,
  pendingFileContext: null,

  currentPillMode: "dictation",
  _selectionLock: false,

  pttPillOpening: false,
  uiohookStarted: false,
  shortcutCaptureActive: false,

  floatingPillTrackInterval: null,
  pillHoverPollInterval: null,
  _pillHoverRect: null,
  _pillHoverRectAt: 0,
  pillHoverSent: false,
  floatingPillLastDisplayId: null,
  floatingPillWasInside: false,
  pillAnchor: null,
  pillDragging: false,
  _pillDragStop: null,
  anchorOverlays: null,
  _anchorOverlayActive: null,

  dictationDetection: null,

  _lastDictationPaste: null,
  _dictIndentLevel: 0,
  _dictAutoIndent: '',

  clipboardBusy: false,
  userClipboardActive: false,
  _clipboardCooldownTimer: null,

  tray: null,
  _pkceVerifier: null,
  _pkceResolve: null,
  _pkceReject: null,

  _pendingIntegration: null,
  _pendingIntegrationTimeout: null,

  recentApps: [],
  currentFocusedAt: 0,
  currentFocusedExe: null,
  _appIconCache: {},
  _faviconCache: {},
  selectedAppSpecs: [],
  _appTrackInterval: null,
  _winWatcher: null,
  _macTrackerScriptPath: null,

  allRunningApps: [],
  _allAppsWatchInterval: null,
  _allAppsWatchBusy: false,

  _browserTabsBusy: false,
};

state.clearConversationState = function({ keepConversation = false } = {}) {
  if (!keepConversation) state.lastConversation = [];
  state.lastScreenContext = "";
  state.lastScreenCapture = null;
  state.lastHighlightText = null;
  state.lastImportedConversationMeta = null;
  state.lastActiveConversationId = null;
  state.currentChatSessionId = null;
  state.sessionMessages = [];
  state.sessionStartTime = null;
};

state.sendToWindow = function(win, channel, data) {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, data);
  }
};

state.isOnboarding = () => !!(state.onboardingWindow && !state.onboardingWindow.isDestroyed());

module.exports = state;
