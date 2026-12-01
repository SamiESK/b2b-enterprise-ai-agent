'use strict';

const state = {
  mainWindow: null,
  onboardingWindow: null,
  // The single pill⇄strip window (see lib/windowManager.js createPillWindow).
  // Was two separate BrowserWindows (miniStripWindow + floatingBtnWindow)
  // before the collapsed-pill/expanded-strip merge — kept the strip's own
  // field name since it needed far fewer call-site renames than the reverse.
  miniStripWindow: null,
  // True while a full-height settings panel (notes/settings/history) covers the
  // expanded strip. The notification shade must not grow the window then: the
  // band it reveals sits behind the panel, invisible, so the grow/shrink is
  // pure jitter — which is exactly what a dictation-end notification did while
  // editing a note. Set by a MutationObserver in the strip renderer.
  stripPanelOpen: false,
  // True while the strip's note editor holds the caret — the mirror main reads
  // to decide whether a finished dictation should be routed into the note
  // (non-activating panel, so a ⌘V paste would miss it) rather than pasted out.
  stripNoteIsDictationTarget: false,
  // The collapsed pill is showing a LISTENING state (dictation or command),
  // mirrored from the renderer (floating-btn setState). collapseStrip reads it
  // to keep the pill visible when the strip closes mid-recording.
  pillListening: false,
  // …and its BUSY (a command still answering in the pill). lib/shortcuts.js
  // ignores the voice hotkeys while it is set.
  pillBusy: false,
  // 'collapsed' (pill capsule, focusable:false) | 'expanded' (strip,
  // focusable:true). The window's OWN isVisible()/isDestroyed() can't tell
  // these apart any more (it's on-screen in both) — this is the source of
  // truth. Written by windowManager.js expandStrip/collapseStrip and the
  // morph settle; read anywhere that used to infer "is the strip open" from
  // a second window's existence/visibility.
  pillViewMode: 'collapsed',
  // floatingBtnEnabled was turned off while the window happened to be
  // expanded — defer hiding it until the next collapse settles rather than
  // yanking an in-use strip away (see windowManager.js setPillVisible).
  pillHiddenWhenIdle: false,
  // Intentional main-window activation in flight (armed by windowManager.js
  // activateMainWindow, incl. tray + Dock-click paths) — consumed by the
  // strip's deferred overlay re-assert so it never yanks the user back.
  // True while a pill-initiated command is narrating its phases IN THE PILL and
  // the strip's expand is deferred until there's an actual answer to stream
  // (ipc/pill.js). Cleared by _endPillBusy/_revealStripForAnswer.
  // Per-frame window-bounds tween handle for the surface morph (windowManager
  // _tweenWindowBounds) — cleared when the morph completes or is superseded.
  _surfTween: null,
  // ── Mercury (the composition-path morph, windowManager _runMercury) ──
  // Nothing here runs per frame: the eight clip animations live on the DWM
  // compositor thread and main only waits out the duration.
  //   _morphSeq   generation counter. Every new morph bumps it; a settle
  //               callback whose captured seq no longer matches returns
  //               immediately, which is what stops a superseded morph from
  //               landing its resting shape on top of the live one.
  //   _morphTimer the single settle timeout (there is no per-frame timer).
  //   _morphSpec  { frames, stage, content, ms, mode, t0 } — kept so an
  //               interrupt can RECONSTRUCT the live silhouette. The native
  //               module can only write a shape, never read one back, so a
  //               re-expand mid-collapse has no other way to know where the
  //               clip actually got to.
  _morphSeq: 0,
  _morphTimer: null,
  _morphSpec: null,
  _deferStripExpand: false,
  // ── ONE TURN OWNS THE PILL ────────────────────────────────────────────────
  // Every command hand-off puts the RENDERER into its busy state
  // (floating-btn.js: setTurnActive(true) + setState(S.BUSY), unconditionally),
  // so every turn owes the pill exactly one `pill-busy-end`. These two make
  // that debt traceable across turns instead of trusting a single boolean that
  // a back-to-back command silently reassigns.
  //   pillTurnSeq   monotonic; bumped by every pill-start-stream. A handler
  //                 whose captured id is no longer the newest is STALE — it
  //                 must not paint the pill, expand the strip, or stream
  //                 chunks into a thread the newer turn now owns.
  //   _pillBusyTurn the turn that currently holds the pill in S.BUSY (0 = the
  //                 pill is resting). Only that turn may release it.
  pillTurnSeq: 0,
  _pillBusyTurn: 0,
  _mainActivationUntil: 0,
  // Armed by the strip's always-on-top-changed(false) (fires mid-Space-
  // transition); suppresses the 150ms moveTop and defers the heavy z-order
  // re-assert while the transition settles.
  _spaceTransitionUntil: 0,
  // True only while the user has red-button-hidden the overlay — blocks the
  // re-promotion restore-net (assertRegularPolicy) from resurrecting a
  // deliberately hidden window. Cleared on any show/intentional activation.
  _overlayUserHidden: false,
  magicDotWindow: null,           // tiny floating dot that appears on text selection
  magicDotClosedAt: 0,            // when the last one closed (lib/quickDotReopen.js)
  contextPickerWindow: null,      // native acrylic "+" context-picker window
  memoryDockWindow: null,         // native acrylic Memory dock (search + view toggle)
  memoryDetailWindow: null,       // native acrylic Memory detail panel
  notifWindow: null,              // native acrylic notification popup window
  transformsWindow: null,         // native acrylic Transforms menu (Notes editor)
  accountWindow: null,            // the account menu under the photo (ipc/accountWindow.js)

  floatingPillRecording: false,
  meetingRecording: false,      // true while meeting capture is active — disables dictation hotkeys
  stripMicRecording: false,     // true while strip's built-in mic button is active
  stripMorphing: false,         // true while the pill⇄strip bounds tween owns the strip window (blocks strip:set-height)
  stripGlass: false,            // true while native glass (vibrancy/WCA acrylic) is live on the strip window
  _budLifting: false,           // true while ipc/notifyBud.js is growing the strip window for the shade — suppresses the stripPosition save (windowManager 'move'), or notifications would walk the strip up the screen one at a time
  pillRung: null,               // {rung,w,h} mirrored from surface-state.js — the surface's live size class
  _liveFrom: null,              // the box the glass is leaving, for a rung's live samples (windowManager _collapsedGlassShape)
  _liveRung: null,              // …and the rung those samples belong to
  lastFocusedApp: null,         // app info captured before hotkey fired
  // True once THIS session has applied the cloud settings blob (or confirmed
  // the cloud is empty). Every settings push to the cloud is gated on it: a
  // push that runs before hydration ships whatever the local store holds — on
  // a fresh install, pure defaults — and the server merge overwrites every key
  // it is sent. That is the reinstall wipe: sign-in pulled the cloud
  // fire-and-forget while onboarding raced ahead and pushed defaults over the
  // user's hotkeys and writing rules. Session-scoped on purpose (not
  // persisted): each boot must re-earn the right to push.
  settingsHydrated: false,
  currentAppTheme: "dark",      // tracks the live theme — updated by overlay
  isQuitting: false,

  lastConversation: [],         // Stores thread for follow-up continuity
  lastCommandAppName: null,     // focused app of the last strip/pill command — resets follow-up on app change (see focusTracker.shouldContinueConversation)
  lastScreenContext: "",        // Display text for history/UI — "[Screen captured]" or plain text
  lastScreenCapture: null,
  lastHighlightText: null,     // the text the user last explicitly highlighted (kept on Screen-Context-off follow-ups)      // { imageBuffer, mimeType } — passed directly to the AI
  lastContextFgSigBy: {},       // per thread ('strip' | 'overlay'): fgSignature of the app in front at that thread's last command — a changed sig means the user moved to a new app/tab, so follow-up pronouns point at the screen again (see lib/commandContext.js)

  lastExternalCursorPoint: null,// last cursor position NOT over the mini-strip window
  _cursorTrackInterval: null,

  lastImportedConversationMeta: null, // { id, title, source } when an imported conversation is active
  lastActiveConversationId: null,     // DB conversation id for the current ongoing thread

  // Live AI response stream feeding the STRIP (typed via ipc/strip.js OR voice via
  // ipc/pill.js). Shared so the strip's stop button cancels whichever is streaming.
  activeAiStreamReq: null,            // the http.ClientRequest of the in-flight stream
  activeAiStreamAborted: false,       // set by strip:cancel-stream; loops check + break
  // Which turn the cancel above was aimed at (pillTurnSeq at cancel time). The
  // voice loop reads `aborted && aiStreamAbortedTurn >= myTurn`, so a NEWER
  // command is un-cancelled by having a higher id — nobody has to reset the
  // boolean. It used to be reset at the top of every stream, which meant a
  // second command silently un-cancelled the first one the user had just
  // stopped, and it carried on typing into their app.
  aiStreamAbortedTurn: 0,
  currentChatSessionId: null,         // Stable ID for the current chat session
  sessionMessages: [],                // All messages in the current session
  sessionStartTime: null,             // ISO string when session started

  pendingScreenContext: "",
  pendingScreenContextPromise: null,
  /**
   * File attached in the strip — cleared after use or on strip close.
   * Shape: { type: 'text', name, content } | { type: 'image', name, mimeType, base64 }
   */
  pendingFileContext: null,

  // 'dictation'  => paste back into last focused app
  // 'global'     => treat as screen context + command in Workspace
  // 'follow-up'  => treat as follow-up question in Workspace
  currentPillMode: "dictation",
  _selectionLock: false,

  pttPillOpening: false,
  uiohookStarted: false,
  shortcutCaptureActive: false, // true while user is recording a new hotkey

  floatingPillTrackInterval: null,
  pillHoverPollInterval: null,   // fast cursor clock for the pill's hover expand
  _pillHoverRect: null,          // window rect the hover tick hit-tests against
  _pillHoverRectAt: 0,           // when that rect was read
  // What the RENDERER was last told the hover boolean is — its `pillHovered`
  // (floating-btn.js) as far as main knows. Deliberately NOT the same field as
  // `pillHoverOpen`: main resets its own model in places that cannot send IPC
  // (collapseStrip, mid-morph), and comparing against the model instead of
  // against what was sent is what left the renderer's flag stuck true and
  // swallowed the first hover after a collapse. Written only by
  // _pushPillHover; false because a freshly loaded renderer boots at false.
  pillHoverSent: false,
  floatingPillLastDisplayId: null,
  floatingPillWasInside: false,
  // Where the pill lives on screen — {h:'left'|'center'|'right', v:'top'|'middle'|'bottom'}.
  // Loaded from the store at boot (createPillWindow), written by the drag-snap
  // (setPillAnchor). null = the default bottom-centre.
  pillAnchor: null,
  // True while the user is dragging the pill (suppresses the hover tracker's
  // re-homing/hover logic, exactly like stripMorphing suppresses it mid-morph).
  pillDragging: false,
  // The active drag's stop function (windowManager.startPillDrag) — lets the
  // renderer's own mouseup end the drag via endPillDrag. null when no drag.
  _pillDragStop: null,
  // The click-through anchor-grid overlays shown during a pill drag — ONE
  // WINDOW PER DISPLAY (Map displayId → BrowserWindow), each created on its
  // own monitor and never moved across displays. _anchorOverlayActive is the
  // one currently showing (the display the drag is over).
  anchorOverlays: null,
  _anchorOverlayActive: null,

  // Dictation correction detection (keystroke tracking)
  // Shape: { id, pastedText, fieldText, selectAll, userEdited, onComplete }
  dictationDetection: null,

  // Dictation continuity
  _lastDictationPaste: null,   // { text, time } — for inter-sentence spacing
  _dictIndentLevel: 0,         // current explicit indent level (0-8 × 2 spaces)
  _dictAutoIndent: '',         // leading whitespace read from focused field (auto-matched)

  // Clipboard coordination — prevents QuickMind from interfering with user copy/paste
  clipboardBusy: false,            // true while any QM operation is touching the clipboard
  userClipboardActive: false,      // true for 1.5s after user presses Ctrl+C/V
  _clipboardCooldownTimer: null,   // timer handle for the cooldown

  tray: null,
  _pkceVerifier: null,
  _pkceResolve: null,
  _pkceReject: null,

  // App-bound integration OAuth connect (mirrors sign-in's _pkce* fields).
  // Holds { provider, state } for the in-flight "Connect" so the loopback /
  // custom-protocol callback can match the returned state to the flow that
  // started it before finalizing via POST /api/integrations/complete.
  _pendingIntegration: null,
  _pendingIntegrationTimeout: null,

  // App context bar — tracks recently focused external apps
  recentApps: [],         // [{ name, exePath, hwnd, iconDataUrl }], max 6, newest first
  currentFocusedAt: 0,    // when the focus tracker last switched to a new app/tab (ms) — compared with lastFocusedApp.at
  currentFocusedExe: null,// exePath of the currently focused external app
  _appIconCache: {},      // exePath → base64 data URL
  _faviconCache: {},      // domain  → base64 data URL (browser tab favicons)
  selectedAppSpecs: [],   // currently displayed chips in context bar (focused + pinned) — synced from renderer
  _appTrackInterval: null,
  _winWatcher: null,           // persistent PowerShell child process (Windows only)
  _macTrackerScriptPath: null, // temp AppleScript file path for macOS focus tracking

  // Real-time open apps list (maintained by the all-apps watcher, macOS only)
  allRunningApps: [],
  _allAppsWatchInterval: null,
  _allAppsWatchBusy: false,

  // Win32 browser tab poller's re-entrancy guard (ipc/strip.js). The tabs it
  // fetches go to state._tabCache, keyed per hwnd — there is no flat tab list.
  _browserTabsBusy: false,
};

/**
 * Reset all conversation-related state to initial values.
 * Call this on logout, "New" button, clear-all-data, and conversation:clear.
 * @param {object} opts
 * @param {boolean} opts.keepConversation — if true, don't clear lastConversation (used by partial resets)
 */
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

/**
 * Safely send an IPC message to a BrowserWindow.
 * No-op if the window is null or destroyed.
 */
state.sendToWindow = function(win, channel, data) {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, data);
  }
};

// True while the onboarding window is alive — used to suppress the real app's
// global hotkeys, QuickDot, floating pill and strip until onboarding completes.
state.isOnboarding = () => !!(state.onboardingWindow && !state.onboardingWindow.isDestroyed());

module.exports = state;
