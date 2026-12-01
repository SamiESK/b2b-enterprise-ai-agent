'use strict';

const { ipcMain, clipboard, app, shell, nativeImage } = require('electron');
const { exec, execFile } = require('child_process');
const path = require('path');
const os   = require('os');
const fs   = require('fs');
const state = require('../lib/appState');
const { screenContextDisplay, captureDisplays } = require('../lib/screenCapture');
const { pasteIntoLastApp } = require('../lib/clipboard');
const { applyRoundedRegion, applyStripClipRegion, activateMainWindow, expandStrip, collapseStrip } = require('../lib/windowManager');
const { convertForApp } = require('../lib/markdownConvert');
// This app's own names, a company's app's included (lib/ownApp.js, ADR 0037).
const OWN_APP_RE = require('../lib/ownApp').anyRe();

let _fetchBrowserTabsWinFn = null; // set inside register(), used by warmupBrowserTabs()

// Build a small JPEG thumbnail data URL from an attached image, stored on the chat
// message so a conversation reopened from history can show the image again (instead
// of the raw "[File: name]" text). Downscaled to keep persisted history small.
function _imageThumbFromBase64(b64) {
  try {
    if (!b64) return null;
    let ni = nativeImage.createFromBuffer(Buffer.from(b64, 'base64'));
    if (ni.isEmpty()) return null;
    if (ni.getSize().width > 360) ni = ni.resize({ width: 360, quality: 'good' });
    return `data:image/jpeg;base64,${ni.toJPEG(70).toString('base64')}`;
  } catch { return null; }
}
function _imageThumbDataUrl(fileCtx) {
  if (!fileCtx || fileCtx.type !== 'image' || !fileCtx.base64) return null;
  return _imageThumbFromBase64(fileCtx.base64);
}

// What reads a paste's HTML decides whether formatting keeps the field's font
// (markdownConvert.js keepsFieldFont): the app on macOS, the program file of
// the window on Windows, where the app name a paste has is a browser tab's title.
function _pasteProgram(origin, appName) {
  if (process.platform !== 'win32') return appName;
  const hwnd = (origin && origin.hwnd) || state.lastFocusedApp?.hwnd || null;
  const chip = hwnd && (state.recentApps || []).find(a => a.hwnd === hwnd);
  return (chip && chip.exePath) || '';
}

function register(deps) {
  const { store, conversationMatcher, streamAICommand, checkHealth, saveToChatHistory } = deps;

  // Strip mic recording state (blocks global hotkeys while mic is active)
  // A renderer's getUserMedia threw (mic denied/revoked) — the capture already
  // failed silently on that side, so surface the once-per-boot explainer here.
  ipcMain.on('mic-permission-denied', () => {
    try { require('../lib/permissionGuard').explain('microphone'); } catch {}
  });

  // The note editor mirrors, to main, whether its caret is live right now —
  // main reads this flag to decide whether a finished dictation is routed into
  // the note (a non-activating panel a ⌘V paste can't reach) or pasted out as
  // usual. The `strip:dictation-inserted` reply is consumed per-request in
  // ipc/pill.js (_routeDictationToStripNote); nothing standing listens here.
  ipcMain.on('strip:dictation-target', (_e, live) => {
    state.stripNoteIsDictationTarget = !!live;
  });

  ipcMain.on('strip:mic-started', () => {
    // JIT mic check for the strip's mic BUTTON path (records in-renderer, so a
    // denied mic fails silently there — the guard explains it, once per boot).
    try { require('../lib/permissionGuard').guard('microphone'); } catch {}
    state.stripMicRecording = true;
    // Pause system audio (Spotify/YouTube/etc.) while dictating/commanding from
    // the strip mic button. The strip records directly in the renderer, so this
    // is the only place that pause fires for the button path — resume happens on
    // stop via strip:resume-media. pauseMedia() handles BOTH Windows (GSMTC) and
    // macOS (media key, pressed only when CoreAudio says media is playing) and
    // is a safe no-op when nothing is playing.
    try { require('./pill').pauseMedia(); } catch {}
    state.sendToWindow(state.miniStripWindow, 'pill-strip-mic-active');
    state.sendToWindow(state.mainWindow, 'strip-mic-active');
  });
  ipcMain.on('strip:mic-stopped', () => {
    state.stripMicRecording = false;
    state.sendToWindow(state.miniStripWindow, 'pill-strip-mic-idle');
    state.sendToWindow(state.mainWindow, 'strip-mic-idle');
  });
  // Strip → Pill: stop or cancel recording (relay mode — strip listening pill buttons)
  ipcMain.on('strip:pill-stop', () => {
    state.sendToWindow(state.miniStripWindow, 'hands-free-stop');
  });
  ipcMain.on('strip:pill-cancel', () => {
    state.sendToWindow(state.miniStripWindow, 'pill-cancel-via-escape');
  });
  ipcMain.on('strip:audio-level', (_, level) => {
    state.sendToWindow(state.miniStripWindow, 'pill-audio-level', level);
  });
  // Open overlay to a specific view from the strip
  ipcMain.on('strip:open-overlay-view', (_, viewId) => {
    if (activateMainWindow()) {
      state.mainWindow.webContents.send('navigate-to-view', viewId);
    }
  });

  // Open overlay directly to a specific meeting note (from the floating pill's "View Note")
  ipcMain.on('pill:open-meeting', (_, meetingId) => {
    // activateMainWindow (not raw show/focus) so switching to the main window's
    // Desktop doesn't bounce the user back to the all-Spaces strip's home Space.
    if (activateMainWindow()) {
      state.mainWindow.webContents.send('open-meeting', meetingId);
    }
  });

  // Open a scheduled task's chat in the overlay (from a strip task card).
  ipcMain.on('strip:open-task', (_, ref) => {
    try { require('./tasks').openRef(ref); } catch (e) { console.warn('[tasks] open from strip failed:', e.message); }
  });

  // Open overlay directly to a specific note (from a strip note action card)
  ipcMain.on('strip:open-note', (_, noteId) => {
    if (activateMainWindow()) {
      state.mainWindow.webContents.send('open-note', noteId);
    }
  });

  // Open overlay directly to the Rules tab (from a strip rule action card) —
  // a dedicated channel rather than reusing strip:open-overlay-view, since that
  // one only carries a view id and Styles & Rules has its own Styles/Rules
  // sub-tab that also needs to be forced to Rules.
  ipcMain.on('strip:open-rules-tab', () => {
    if (activateMainWindow()) {
      state.mainWindow.webContents.send('open-rules-tab');
    }
  });

  ipcMain.on('overlay:mic-started', () => {
    // Same JIT mic check for the overlay's mic button path.
    try { require('../lib/permissionGuard').guard('microphone'); } catch {}
    state.overlayMicActive = true;
    // The chat composer's mic pauses the music like the hotkeys and the
    // strip's mic do. It records in its own renderer, so this is the only
    // place that pause can fire for it.
    try { require('./pill').pauseMedia(); } catch { /* the music plays on; recording does not depend on it */ }
    state.sendToWindow(state.miniStripWindow, 'overlay-mic-active');
  });
  ipcMain.on('overlay:mic-stopped', () => {
    state.overlayMicActive = false;
    // Sent once the composer has let go of the mic (sent, or thrown away), so
    // AirPods can return to music quality before the music comes back.
    try { require('./pill').resumeMedia(); } catch { /* nothing was paused, or it cannot be resumed */ }
    state.sendToWindow(state.miniStripWindow, 'overlay-mic-idle');
  });
  // Pill stop/cancel relay — pill buttons control the strip's mic
  ipcMain.on('strip-relay-mic-stop', () => {
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send('strip-cmd-mic-stop');
    }
  });
  ipcMain.on('strip-relay-mic-cancel', () => {
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send('strip-cmd-mic-cancel');
    }
  });

  // Cancel the active AI stream
  let _activeStreamAborted = false;
  let _activeStreamReq = null; // HTTP request object from the current stream
  let _streamGen = 0;          // bumped per command; lets a newer command stop an in-flight reconnect loop
  ipcMain.on("strip:cancel-stream", () => {
    _activeStreamAborted = true;
    if (_activeStreamReq) {
      try { _activeStreamReq.destroy(); } catch {}
      _activeStreamReq = null;
    }
    // Also tear down a VOICE-path stream (ipc/pill.js) — it streams into the same
    // strip but tracks its request in shared appState. This is what makes the stop
    // button work for spoken answers, not just typed ones.
    state.activeAiStreamAborted = true;
    state.aiStreamAbortedTurn = state.pillTurnSeq;  // aim the stop at the turn that is live NOW
    if (state.activeAiStreamReq) {
      try { state.activeAiStreamReq.destroy(); } catch {}
      state.activeAiStreamReq = null;
    }
    // User message was never pushed to lastConversation (deferred until done),
    // so no cleanup needed — the cancelled exchange simply doesn't exist in history.
  });

  // Text command typed directly in the strip — same streaming pipeline as voice.
  // The strip is already open (expanded) so we skip expandStrip and just stream into it.
  ipcMain.on("strip-text-command", async (_, { command, screenContext, conversation, conversationId, selectedApps, pinnedMeetings, preferredModel, attachFile, attachFiles, attachImages }) => {
    _activeStreamAborted = false;
    _activeStreamReq = null;
    const _myGen = ++_streamGen; // any later command makes this stale, stopping its reconnect loop
    if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return;

    const sendToStrip = (channel, data) => {
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send(channel, data);
      }
    };
    // The server's keep-alive, passed to the strip while this command is the
    // live one: its stall timer counts it, so a long stretch with nothing to
    // show (a long file's next part, a model thinking) is not a timeout.
    const _alive = () => { if (!_activeStreamAborted && _streamGen === _myGen) sendToStrip('strip-stream-alive', {}); };

    // Consume the attachment(s) for this command. DOCUMENTS travel as an array
    // in attachFiles (up to 5, combined into ONE AI context server-side); a legacy
    // single attachFile is still accepted for back-compat. Prefer the payload
    // (race-proof) over state.pendingFileContext, which the badge-clear IPC could
    // null before this handler ran — that's how attachments kept vanishing right
    // before a "put it in a doc" command.
    const _docs = Array.isArray(attachFiles)
      ? attachFiles.filter(f => f && f.content)
      : (attachFile && attachFile.type !== 'image' ? [attachFile] : []);
    // Legacy image/voice attachment holder (documents now live in _docs). Only an
    // image can ride this channel now (pasted images use attachImages directly;
    // the voice path uses state.pendingFileContext).
    const fileCtxForStream = (attachFile && attachFile.type === 'image' ? attachFile : null) || state.pendingFileContext;
    state.pendingFileContext = null;
    // Ensure the renderer drops its file chip once the attachment is consumed —
    // covers any path where the renderer's own post-send clear didn't run.
    if (_docs.length || fileCtxForStream) sendToStrip("strip-clear-file");

    // Start conversation matcher early so it runs in parallel with screen capture.
    // Only run if there's no existing follow-up thread — if the user is already mid-thread
    // the matcher isn't needed.
    //
    // WHAT THE STRIP SHOWS IS WHAT THE AI GETS (lib/stripChat.js). A question
    // typed under a thread on screen continues it, whatever app is behind the
    // strip: a chat survives a close now, and "continue where I left off" from
    // another app must not be answered as a stranger. (A follow-up after an
    // app switch still looks at the new screen: screenRef.followUpForGate.)
    // Main's own copy, which the person cannot see, continues only in the same
    // app, as before — a vague "write a follow up message here" in Slack is
    // not an old Outlook reply's next turn. The app is noted either way.
    const rendererConv = Array.isArray(conversation) ? conversation : [];
    const _focusTracker = require('../lib/focusTracker');
    const priorConversation = require('../lib/stripChat').priorForTyped({
      shown: rendererConv.map(m => ({ role: m.role, content: m.content })),
      kept: Array.isArray(state.lastConversation) ? state.lastConversation.slice() : [],
      sameApp: _focusTracker.shouldContinueConversation(_focusTracker.getFocusedAppName()),
    });
    const MATCHER_TIMEOUT_MS = 400;
    const matcherPromise = (command && priorConversation.length === 0)
      ? Promise.race([
          conversationMatcher.findMatch(command),
          new Promise(resolve => setTimeout(() => resolve(null), MATCHER_TIMEOUT_MS)),
        ])
      : Promise.resolve(null);

    const { resolveCommandContext } = require('../lib/commandContext');
    const { sc, hotkeyVisualCapture, mixedVisualCapture, includeCurrentScreen, currentScreen } = await resolveCommandContext({
      command,
      screenContext,
      selectedApps,
      pinnedMeetings,
      isFollowUp: Array.isArray(conversation) && conversation.length > 0,
      usePendingCapture: true, // strip hotkeys pre-warm a capture at press time
      // The shared Screen Context switch (ipc/contextPicker.js). The strip used
      // to ignore it entirely: switched off, a screen question still captured
      // and sent the screen. Only the overlay passed its toggle through.
      bareCapture: state.screenContextEnabled !== false,
      // A pasted image is the subject: no implicit capture of the page behind
      // (pinned apps, meetings and links still resolve).
      attachedImage: (Array.isArray(attachImages) && attachImages.length > 0)
        || !!(fileCtxForStream && fileCtxForStream.type === 'image')
        // the main-side paste latch, recovered below when the renderer lost it
        || !!(state.lastAttachedImages && (Date.now() - state.lastAttachedImages.ts) < 30000),
      attachedDocument: _docs.length > 0 || !!(fileCtxForStream && fileCtxForStream.type !== 'image'),
    });

    // Our own notices to the model ("could not be captured", "Screen Context is
    // off") are not screen content: the renderer replays scDisplay as the next
    // turn's context, so echoing one kept telling the model Screen Context was
    // off after it had been turned back on.
    const scDisplay = require('../lib/contextRules').withoutContextMarkers(screenContextDisplay(sc)) || '';

    // Await matcher result (will already be resolved since sc capture takes longer)
    const autoMatch = await matcherPromise;
    console.log("[QM TextCmd Match] command:", JSON.stringify(command?.slice(0, 60)));
    console.log("[QM TextCmd Match] autoMatch:", autoMatch ? `"${autoMatch.title}"` : null);

    // If the matcher found an imported conversation and there's no existing thread,
    // use that conversation as context so the AI can answer questions about it.
    let effectivePrior = priorConversation;
    let matchedConv = null;
    if (autoMatch && priorConversation.length === 0) {
      matchedConv = autoMatch;
      effectivePrior = (autoMatch.messages || []).map(m => ({ role: m.role, content: m.content }));
      state.lastImportedConversationMeta = { id: autoMatch.id, title: autoMatch.title, source: autoMatch.source };
    }

    state.lastConversation = effectivePrior.slice();
    // Breadcrumb prefix: multiple docs → "[Files: a.pdf, b.pdf]", one doc/image →
    // "[File: name]" (unchanged single-file behavior).
    let _fileBreadcrumb = null;
    if (_docs.length > 1) _fileBreadcrumb = `[Files: ${_docs.map(d => d.name).join(', ')}] `;
    else if (_docs.length === 1) _fileBreadcrumb = `[File: ${_docs[0].name}] `;
    else if (fileCtxForStream) _fileBreadcrumb = `[File: ${fileCtxForStream.name}] `;
    const textCmdHistoryContent = _fileBreadcrumb
      ? `${_fileBreadcrumb}${command || ""}`.trim()
      : command;
    // Don't push user message to lastConversation yet — wait until stream completes.
    // If cancelled, the message won't be in the conversation and won't be saved.
    const _pendingUserMsg = textCmdHistoryContent;
    const _pendingUserTs = Date.now();

    try {
      let fullResult = "";
      // This reply's web sources. They arrive BEFORE done, while the reply is
      // not in the conversation yet, so they wait here and are saved with it.
      let _turnSources = null;
      let _turnSaved = false;
      const _reply = () => ({ role: "assistant", content: fullResult, ts: Date.now(), ...(_turnSources && _turnSources.length ? { sources: _turnSources } : {}) });
      let intent = "general";
      let shouldPaste = false;
      // An Assistant action came on this stream. The reply then never pastes,
      // even when the action came on its own (the server's retry), outside
      // the reply's text.
      let _assistantActed = false;
      let _streamInterrupted = false; // set when the network drops mid-response

      const isFollowUp = effectivePrior.length > 0;
      // When using an imported conversation as context, don't also inject the screenshot —
      // it would pollute the imported thread. Selected text / explicit context is fine.
      const contextForAI = matchedConv ? "" : sc;

      // Establish the session ID BEFORE sending the request so the server uses the
      // same ID in appendExchange and saveToChatHistory uses the same ID locally.
      // This prevents the dual-write bug where hist_* and qm_* both get created for
      // the same conversation.
      //
      // Only accept the renderer's conversationId when we have no in-progress session
      // (sessionMessages is empty). If a session is already active, keep our existing
      // ID — the renderer may have a stale ID from a previous session (e.g. from
      // getConvActive() returning an old qm_* ID after hotkey close/reopen).
      const hasActiveSession = Array.isArray(state.sessionMessages) && state.sessionMessages.length > 0;
      if (conversationId && !hasActiveSession && state.currentChatSessionId !== conversationId) {
        state.currentChatSessionId = conversationId;
      }
      if (!state.currentChatSessionId) {
        state.currentChatSessionId = `hist_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        if (!state.sessionStartTime) state.sessionStartTime = new Date().toISOString();
      }

      // Whole text first: every command sends the screen text whole, up to one
      // budget, and says so past it (lib/contextBudget.js, ADR 0032).
      const _safeContext = require('../lib/contextBudget').trimScreenContext(contextForAI);
      if (_safeContext !== contextForAI) console.log(`[QM] Screen context cut to the budget (${contextForAI.length} chars read)`);
      const textCmdPayload = {
        command,
        screenContext:       _safeContext,
        // The focused app's display name (e.g. "Sami Eskirjeh (DM) - ... - Slack")
        // — lets the server deterministically decide which app-scoped rules
        // (e.g. "when I'm on Slack...") actually apply right now, instead of
        // leaving that judgment to the model (which can and does bleed a
        // Slack-scoped rule into an unrelated email).
        appName:             require('../lib/focusTracker').getFocusedAppName(),
        // The user's per-situation tone, for text written AS THEM. Fenced
        // server-side to composed output only — see formatStyleContext.
        styleSettings:       store.get('styleSettings') || undefined,
        styleContext:        require('../lib/focusTracker').focusedStyleContext(),
        conversationHistory: isFollowUp ? effectivePrior : [],
        conversationId:      state.currentChatSessionId,
        preferredModel:      preferredModel || 'auto',
        // QuickMind Assistant on this computer (ADR 0025): nothing while off.
        ...require('./assistant').requestFields(),
      };
      // What context rode along — saved on the user message server-side so
      // history renders the same chips as live (Screen chip + each selected
      // app) instead of ever showing raw context text.
      const _sanitizeIcon = (i) => (typeof i === 'string' && /^data:image\//.test(i)) ? i : null;
      const _ctxChips = [];
      {
        const _fg = require('../lib/screenRef').currentFgApp(state.recentApps, state.currentFocusedExe);
        // Only PINNED apps are an explicit selection; the auto Screen-Context chip
        // (autoFocus) shows as the "Screen Context" chip below, not as a named app.
        const _explicitSel = Array.isArray(selectedApps) ? selectedApps.filter(a => a && !a.autoFocus) : [];
        const _hasSelected = _explicitSel.length > 0;
        const _bareAttached = !_hasSelected && ((typeof _safeContext === 'string'
          && require('../lib/contextRules').withoutContextMarkers(_safeContext)) || hotkeyVisualCapture);
        if (_fg && state.screenContextEnabled !== false && (_bareAttached || includeCurrentScreen)) {
          _ctxChips.push({ label: 'Screen Context', icon: _sanitizeIcon(_fg.iconDataUrl), title: (_fg.displayName || _fg.name || '').slice(0, 200) });
        }
        if (_hasSelected) {
          for (const a of _explicitSel) {
            const _lbl = a.displayName || a.tabTitle || a.name || a.appName;
            if (_lbl) _ctxChips.push({ label: String(_lbl).slice(0, 160), icon: _sanitizeIcon(a.iconDataUrl || a.favicon), title: String(_lbl).slice(0, 200) });
            if (_ctxChips.length >= 4) break;
          }
        }
      }
      if (_ctxChips.length) textCmdPayload.contextChips = _ctxChips;
      // A DOCUMENT and IMAGE(S) can arrive together. Images ride the dedicated
      // attachImages channel (server shows them to the model AND embeds them into
      // a generated file); the document rides fileText/fileName (RAG'd / edited).
      if (Array.isArray(attachImages) && attachImages.length) {
        textCmdPayload.attachImages = attachImages.map(img => ({ data: img.base64, mimeType: img.mimeType }));
      }
      // Legacy image via the fileCtxForStream channel (voice / pendingFileContext).
      if (fileCtxForStream && fileCtxForStream.type === "image") {
        // Image-only (nothing pinned) → the image is the subject; drop the
        // implicit screen text. With apps PINNED the image is additive and their
        // text stays — the same rule as the voice path and screenImagesToSend.
        const _pinned = Array.isArray(selectedApps) && selectedApps.some(a => a && !a.autoFocus);
        if (!_pinned) textCmdPayload.screenContext = undefined;
        const allImages = fileCtxForStream._allImages || [fileCtxForStream];
        textCmdPayload.attachImages = allImages.map(img => ({ data: img.base64, mimeType: img.mimeType }));
      }
      // DOCUMENTS ride their own fields so the server can RAG large files without
      // the content polluting the screen context channel. Send the new multi-file
      // `files` array (server RAGs each and combines into one context) AND set the
      // legacy fileText/fileName to the FIRST doc so an older server still works.
      if (_docs.length) {
        textCmdPayload.files = _docs.map(d => ({ name: d.name, content: d.content }));
        textCmdPayload.fileText = _docs[0].content;
        textCmdPayload.fileName = _docs[0].name;
      } else if (fileCtxForStream && fileCtxForStream.type !== "image") {
        // Legacy single document via state.pendingFileContext.
        textCmdPayload.fileText = fileCtxForStream.content;
        textCmdPayload.fileName = fileCtxForStream.name;
      }
      // Main-side rescue: the renderer's clear-race can drop a just-pasted image
      // before it reaches this handler. The main process latched the bytes at
      // paste time (strip-file-attached) and the badge-clear IPC never wipes that
      // latch, so recover the image here when nothing else carried it through.
      if ((!Array.isArray(textCmdPayload.attachImages) || !textCmdPayload.attachImages.length)
          && state.lastAttachedImages
          && (Date.now() - state.lastAttachedImages.ts) < 30000) {
        textCmdPayload.attachImages = state.lastAttachedImages.images;
        console.log(`[file] recovered ${state.lastAttachedImages.images.length} pasted image(s) from main-side latch (renderer cleared before send)`);
      }
      // This command consumes the paste — drop the latch so a later text-only
      // follow-up doesn't re-embed the same image.
      state.lastAttachedImages = null;
      // Mixed capture: attach screenshot of visual-only windows (e.g. Figma) alongside text context.
      // Skip screenshot when text context is already large to avoid oversized payloads.
      // Only attach screenshot when text extraction returned nothing meaningful.
      // Text context + base64 screenshot together often exceed OpenRouter's payload limit.
      const _scLen = typeof textCmdPayload.screenContext === 'string' ? textCmdPayload.screenContext.length : 0;
      // Assemble the images to send:
      //  - the chip-selected app screenshot (mixedVisualCapture) OR the bare-hotkey
      //    full-screen shot (hotkeyVisualCapture), and
      //  - the user's CURRENT screen when apps were also selected (includeCurrentScreen),
      //    so the model always sees what they're looking at PLUS the selected apps.
      // The images that come from an explicit selection, in order: the current
      // screen (only alongside pinned apps — resolveCommandContext decides it is
      // genuinely current, and with Screen Context on), the pinned windows'
      // screenshots, the pinned displays. The bare-hotkey shot is kept apart.
      const _selImgs = [];
      if (includeCurrentScreen && currentScreen?.imageBuffer) {
        _selImgs.push({ data: currentScreen.imageBuffer.toString('base64'), mimeType: currentScreen.mimeType || 'image/jpeg' });
      }
      if (mixedVisualCapture) {
        _selImgs.push({ data: mixedVisualCapture.imageBuffer.toString('base64'), mimeType: mixedVisualCapture.mimeType });
      }
      // Whole-display selections are always captured — one image per display.
      try {
        if (state.selectedAppSpecs && state.selectedAppSpecs.some(a => a.isDisplay)) {
          for (const dc of await captureDisplays(state.selectedAppSpecs)) {
            _selImgs.push({ data: dc.imageBuffer.toString('base64'), mimeType: dc.mimeType });
          }
        }
      } catch (e) { console.error('[QM] display capture failed:', e?.message); }
      const _bareImg = hotkeyVisualCapture
        ? { data: hotkeyVisualCapture.imageBuffer.toString('base64'), mimeType: hotkeyVisualCapture.mimeType }
        : null;
      // AN ATTACHED IMAGE IS ADDITIVE (contextRules.screenImagesToSend). This
      // used to drop EVERY screenshot once an image was pasted, so a pinned
      // visual-only app or a pinned display vanished without a word — the voice
      // path had already been fixed to keep them. Only the implicit bare-hotkey
      // shot stays out, since next to an attached image it reads as a second
      // subject.
      const _hasAttachment = !!fileCtxForStream
        || (Array.isArray(textCmdPayload.attachImages) && textCmdPayload.attachImages.length > 0);
      const _imgs = require('../lib/contextRules').screenImagesToSend({
        hasAttachment: _hasAttachment, selected: _selImgs, bare: _bareImg,
      });
      if (_imgs.length > 0) {
        if (_imgs.length === 1) textCmdPayload.screenCapture = _imgs[0];
        else textCmdPayload.screenCaptures = _imgs;
        console.log(`[QM] Payload: ${_imgs.length} image(s) + text (${_scLen} chars)${_hasAttachment ? ' + attached image(s)' : ''}`);
      } else {
        console.log(`[QM] Payload: text-only (${_scLen} chars), images ${_bareImg || _selImgs.length ? 'skipped' : 'none'}`);
      }
      require('./assistant').logRequest(textCmdPayload);
      // If cancelled during pre-processing (URL fetch, screen capture, etc.), bail before
      // creating the HTTP connection at all.
      if (_activeStreamAborted) return;

      const _streamT0 = Date.now();
      const stream = streamAICommand(textCmdPayload, undefined, { onAlive: _alive });
      let _firstEventLogged = false;

      for await (const event of stream) {
        // First event is always stream_req — capture the HTTP request object for this
        // specific stream. Using a per-call local avoids cross-stream contamination
        // when strip and overlay chat run concurrently.
        if (event.type === 'stream_req') {
          _activeStreamReq = event.req;
          if (_activeStreamAborted) {
            try { _activeStreamReq.destroy(); } catch {}
            _activeStreamReq = null;
          }
          continue;
        }
        if (!_firstEventLogged) {
          console.log(`[TIMING] first SSE event (${event.type}): ${Date.now() - _streamT0}ms after streamAICommand call`);
          _firstEventLogged = true;
        }
        if (_activeStreamAborted) {
          // Destroy the live HTTP request so the server connection closes immediately
          if (_activeStreamReq) { try { _activeStreamReq.destroy(); } catch {} _activeStreamReq = null; }
          break;
        }
        if (event.type === "intent") {
          intent = event.intent;
          shouldPaste = !!event.paste;
          // Auto-expand if collapsed or minimized when the answer arrives
          // (e.g. the user collapsed it right after sending). pillViewMode is
          // the source of truth — isVisible() can't tell collapsed from
          // expanded any more (the window is on-screen in both).
          if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
            if (state.miniStripWindow.isMinimized()) state.miniStripWindow.restore();
            if (state.pillViewMode !== 'expanded') {
              expandStrip(store, {});
            }
          }
          sendToStrip("strip-stream-intent", {
            intent,
            paste: shouldPaste,
            transcript: command,
            screenContext: scDisplay,
            conversationHistory: state.lastConversation,
          });
        } else if (event.type === "chunk") {
          fullResult += event.content;
          sendToStrip("strip-stream-chunk", { chunk: event.content });
        } else if (event.type === "done") {
          // If user cancelled, don't save anything — user message was never pushed
          if (_activeStreamAborted) break;
          // Strip ACTION_JSON line from the displayed result — kept in fullResult for memory/history
          const displayResult = fullResult.replace(/\n?ACTION_JSON:\{[\s\S]*?\}\s*$/m, '').trimEnd();
          // A QuickMind Assistant action is done on screen (ipc/assistant.js):
          // its one-line reply is never pasted into the user's app.
          if (shouldPaste && (_assistantActed || require('./assistant').replyHasAssistantAction(fullResult))) shouldPaste = false;
          // Persist a thumbnail of the attached image so reopened chats show it.
          // Images now travel via attachImages ({data,mimeType}); use the first
          // one. Fall back to a legacy pendingFileContext image if present.
          const _imgThumb = (Array.isArray(attachImages) && attachImages[0] && attachImages[0].data)
            ? _imageThumbFromBase64(attachImages[0].data)
            : _imageThumbDataUrl(fileCtxForStream);
          // Persist non-image uploads (PDF/DOCX/XLSX/…) as file metadata so a
          // reopened chat shows a proper file chip, not a raw "[File: name]" prefix.
          const _fileMeta = _docs.length
            ? { name: _docs.length > 1 ? `${_docs.length} files` : _docs[0].name, type: (_docs.length === 1 && _docs[0].type) ? _docs[0].type : 'file' }
            : (fileCtxForStream && fileCtxForStream.type !== 'image' && fileCtxForStream.name)
              ? { name: fileCtxForStream.name, type: fileCtxForStream.type || 'file' }
              : null;
          // Now that stream completed successfully, add both messages to conversation
          if (_pendingUserMsg) state.lastConversation.push({ role: "user", content: _pendingUserMsg, ts: _pendingUserTs || Date.now(), ...(_imgThumb ? { image: _imgThumb } : {}) });
          state.lastConversation.push(_reply());
          state.lastScreenContext = scDisplay;
          // Append to session log — survives context resets, only cleared by New/logout
          if (!state.sessionStartTime) state.sessionStartTime = new Date().toISOString();
          if (textCmdHistoryContent) {
            state.sessionMessages.push({ role: 'user', ts: Date.now(), content: textCmdHistoryContent, ...(_imgThumb ? { image: _imgThumb } : {}), ...(_fileMeta ? { attachedFile: _fileMeta } : {}), ...(_ctxChips.length ? { ctxChips: _ctxChips } : {}) });
            state.sessionMessages.push(_reply());
          }
          _turnSaved = true;
          saveToChatHistory(scDisplay);
          // Record this TYPED command in Insights stats (the overlay owns qm_stats;
          // voice commands record via dictation-transcript — this covers typed ones).
          try {
            const _wc = (command || '').trim().split(/\s+/).filter(Boolean).length;
            state.sendToWindow(state.mainWindow, 'command-recorded', {
              intent: intent || 'general',
              command: command || '',
              wordCount: _wc,
              app: (state.lastFocusedApp && state.lastFocusedApp.app) || '',
            });
          } catch {}
          // Persist new exchange back to the matched imported conversation
          if (matchedConv && command && fullResult) {
            conversationMatcher.appendExchange(matchedConv.id, command, fullResult);
          }
          sendToStrip("strip-stream-done", {
            result: displayResult,
            intent,
            paste: shouldPaste,
            conversationHistory: state.lastConversation,
            // At its length limit (server/answerContinue.js): not pasted while
            // cut, and a card under it offers the rest ("strip-continue-answer").
            cut: !!event.cut,
            continuable: event.continuable !== false,
          });
        } else if (event.type === "conversation_saved") {
          // Adopt the server's id + title for the cached thread (ipc/conversations.js).
          try { state.noteServerConversationSaved?.(event.conversationId, event.title, { localId: state.currentChatSessionId }); } catch {}
          if (event.conversationId && state.currentChatSessionId !== event.conversationId) state.currentChatSessionId = event.conversationId;
          state.lastActiveConversationId = event.conversationId;
          sendToStrip("strip-conversation-saved", { conversationId: event.conversationId });
        } else if (event.type === "memories_used") {
          sendToStrip("strip-memories-used", { count: event.count });
        } else if (event.type === "action") {
          // An Assistant action runs as a card in this conversation (its
          // steps, questions and confirmations) while the hand works on
          // screen (ipc/assistant.js).
          const _assistant = require('./assistant');
          if (_assistant.isAssistantAction(event.action)) {
            _assistantActed = true;
            _assistant.logAction(event.action, 'strip');
            _assistant.handleStreamAction(event.action, (r) => sendToStrip("strip-assistant-result", r), _assistant.stripSurface());
          } else {
            sendToStrip("strip-action-pending", { action: event.action });
          }
        } else if (event.type === "assistant_offer") {
          require('./assistant').logOffer(event);
        } else if (event.type === "model_used") {
          sendToStrip("strip-model-used", { model: event.model });
        } else if (event.type === "premium_exhausted") {
          // Out of premium credits on a model the user picked: the answer still
          // comes (on Auto); the strip explains it under the answer.
          sendToStrip("strip-premium-exhausted", { model: event.model, resetsAt: event.resetsAt, canBuy: !!event.canBuy });
        } else if (event.type === "file_ready") {
          console.log(`[file] file_ready received → forwarding to strip: ${event.file?.filename} (${event.file?.size} bytes)`);
          sendToStrip("strip-file-ready", event.file);
        } else if (event.type === "reminder_created") {
          // Carries the reminder id (only known after the DB insert) — let the
          // chat card wire Dismiss. Relay to both windows.
          sendToStrip("strip-reminder-action", { action: event.type, reminder: event.reminder });
          state.sendToWindow(state.mainWindow, 'overlay-chat:reminder-action', { action: event.type, reminder: event.reminder });
        } else if (event.type === "task_created" || event.type === "task_updated" || event.type === "task_stopped" || event.type === "task_failed") {
          // A scheduled task (ADR 0023) made, changed or stopped by this reply:
          // a card in the strip, and the overlay's Tasks page refreshes.
          sendToStrip("strip-task-action", { action: event.type, task: event.task || null, code: event.code || null, message: event.message || null });
          if (event.type !== "task_failed") {
            state.sendToWindow(state.mainWindow, 'tasks:changed', {});
            try { require('./tasks').poke(); } catch {}
          }
        } else if (event.type === "note_created" || event.type === "note_updated" || event.type === "note_deleted") {
          // Carries the note id (only known after the DB write) — let the strip
          // make its note card clickable, and refresh the overlay's Notes view.
          sendToStrip("strip-note-action", { action: event.type, note: event.note });
          state.sendToWindow(state.mainWindow, 'overlay-chat:note-action', { action: event.type, note: event.note });
          require('./notes').broadcastNoteAction(event);
        } else if (event.type === "dictionary_added") {
          // A chat added a word (server [DICT_ADD]): into the local copy now, so the
          // next dictation listens for it (main.js applyDictionaryServerAdd).
          try { if (state.applyDictionaryServerAdd) state.applyDictionaryServerAdd(event.entry); } catch {}
        } else if (event.type === "rule_suggested" || event.type === "rule_created" || event.type === "rule_updated" || event.type === "rule_deleted") {
          // rule_suggested never persisted anything server-side (it's a confirm-
          // first card) — the other three carry the written rule. Relay to both
          // windows so a rule card stays in sync wherever it's clicked.
          sendToStrip("strip-rule-action", { action: event.type, rule: event.rule });
          state.sendToWindow(state.mainWindow, 'overlay-chat:rule-action', { action: event.type, rule: event.rule });
        } else if (event.type === "status") {
          // Phase narration ("Reading your file…", "Looking at your screen…",
          // "Gathering your context…", "Searching the web…", "Creating your file…").
          // A status flagged `step` duplicates a step event for older builds;
          // this one draws the step itself (step trail, ADR 0017).
          if (!event.step) sendToStrip("strip-status", { phase: event.phase, label: event.label });
        } else if (event.type === "step") {
          sendToStrip("strip-step", event.step);
        } else if (event.type === "search_start") {
          sendToStrip("strip-search-start", { query: event.query });
        } else if (event.type === "sources") {
          // Web-search citations — render as source chips under the answer, and
          // persist on the last assistant message so reopening re-renders them
          // (same approach as images: 'done' saved the exchange moments ago).
          // WHAT THE SERVER ACTUALLY SENT, in the terminal log. The renderer's
          // console is not in the log anyone pastes, so "the chips did not
          // appear" could mean an empty payload, an old-shape payload, or a
          // renderer that failed — three very different bugs that looked
          // identical from outside. One line ends that.
          try {
            const _s = Array.isArray(event.sources) ? event.sources : [];
            console.log(`[sources] n=${_s.length}`
              + `${_s.length ? ' shape=' + (Number.isFinite(_s[0].n) ? 'normalized' : 'legacy(no n)') : ''}`
              + `${_s.length ? ' spans=' + _s.filter(x => x && x.span).length : ''}`
              + `${_s.length ? ' → ' + _s.slice(0, 4).map(x => (x && (x.domain || x.url)) || '?').join(', ') : ''}`);
          } catch { /* a log line must never cost the citation it describes */ }
          sendToStrip("strip-sources", { sources: event.sources });
          // Saved with THIS reply (_reply, at done). Put on "the last assistant
          // message" as they arrived, they landed on the PREVIOUS reply: this
          // one reopened with its [1] as a bare number, and the one before it
          // gained a chip it never cited.
          _turnSources = event.sources;
          // Only a copy sent after done still needs attaching here.
          if (_turnSaved) {
            try {
              const _attach = (arr) => {
                if (!Array.isArray(arr)) return;
                for (let i = arr.length - 1; i >= 0; i--) {
                  if (arr[i].role === "assistant") { arr[i].sources = event.sources; break; }
                }
              };
              _attach(state.sessionMessages);
              _attach(state.lastConversation);
              saveToChatHistory(scDisplay);
            } catch { /* the live render still has them */ }
          }
        } else if (event.type === "images") {
          sendToStrip("strip-search-images", { images: event.images });
          // Persist the photo grid on the last assistant message so reopening the
          // conversation re-renders it ('done' saved the exchange moments ago;
          // images arrive just after, so attach them and re-save). Without this,
          // typed image queries showed the grid live but lost it on revisit.
          try {
            const _attach = (arr) => {
              if (!Array.isArray(arr)) return;
              for (let i = arr.length - 1; i >= 0; i--) {
                if (arr[i].role === "assistant") { arr[i].images = event.images; break; }
              }
            };
            _attach(state.sessionMessages);
            _attach(state.lastConversation);
            saveToChatHistory(scDisplay);
          } catch {}
        } else if (event.type === "interrupted") {
          // Network dropped mid-response — stop consuming; reconnect logic runs below.
          _streamInterrupted = true;
          break;
        } else if (event.type === "error") {
          // A server-emitted LOGICAL error (quota/plan cap in routes/ai.js, or a
          // command failure) arrives as a normal yielded event and the server ends
          // the stream WITHOUT a `done`. Without this branch the strip spinner hangs
          // forever and the plan-cap upgrade prompt (event.code) is never surfaced.
          // Forward it like conversations.js does, then stop consuming. We do NOT
          // set _streamInterrupted, so the reconnect path below is correctly skipped
          // (a logical error is not a network drop and must not be retried).
          sendToStrip("strip-stream-error", {
            message: event.error || event.message || "Something went wrong",
            code: event.code || null,
          });
          // A plan cap is also said on the pill, as a failure with an Upgrade
          // button — the pill was the thing still narrating the turn.
          try { require('./pill').notifyPlanLimit(event.code); } catch {}
          break;
        }
      }

      // ── Mid-stream network drop: reconnect and continue the response ──────────
      // An LLM stream can't be truly resumed, so once the server is reachable again
      // we ask the model to continue from exactly where the partial text stopped and
      // pipe the continuation into the SAME bubble so it reads as one response.
      if (_streamInterrupted && !_activeStreamAborted && _streamGen === _myGen) {
        const _sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const MAX_TRIES = 8;        // up to ~8 reconnect attempts
        const RETRY_GAP_MS = 2500;  // wait between reachability probes
        let _resumed = false;
        const _stale = () => _activeStreamAborted || _streamGen !== _myGen;
        sendToStrip("strip-stream-reconnecting", {});

        for (let _try = 1; _try <= MAX_TRIES && !_resumed && !_stale(); _try++) {
          await _sleep(RETRY_GAP_MS);
          if (_stale()) break;
          const _online = await checkHealth().catch(() => false);
          if (!_online) continue; // still offline — keep waiting

          // Server reachable — request a continuation from where it cut off.
          _streamInterrupted = false;
          const _contPayload = {
            command: "Your previous reply was cut off by a network drop. Continue it from EXACTLY where it stopped — do not repeat any words already written, do not restart, and add no preamble or acknowledgement.",
            conversationHistory: [
              ...effectivePrior,
              { role: 'user', content: _pendingUserMsg || command },
              { role: 'assistant', content: fullResult },
            ],
            preferredModel: preferredModel || 'auto',
          };
          try {
            const contStream = streamAICommand(_contPayload, undefined, { onAlive: _alive });
            for await (const ev of contStream) {
              if (ev.type === 'stream_req') {
                _activeStreamReq = ev.req;
                if (_stale()) { try { _activeStreamReq.destroy(); } catch {} _activeStreamReq = null; }
                continue;
              }
              if (_stale()) {
                if (_activeStreamReq) { try { _activeStreamReq.destroy(); } catch {} _activeStreamReq = null; }
                break;
              }
              if (ev.type === 'chunk') {
                fullResult += ev.content;
                sendToStrip("strip-stream-chunk", { chunk: ev.content }); // appends to the same bubble
              } else if (ev.type === 'interrupted') {
                _streamInterrupted = true; // dropped again — outer loop retries
                break;
              } else if (ev.type === 'conversation_saved') {
                try { state.noteServerConversationSaved?.(ev.conversationId, ev.title, { localId: state.currentChatSessionId }); } catch {}
                if (ev.conversationId && state.currentChatSessionId !== ev.conversationId) state.currentChatSessionId = ev.conversationId;
                state.lastActiveConversationId = ev.conversationId;
                sendToStrip("strip-conversation-saved", { conversationId: ev.conversationId });
              } else if (ev.type === 'done') {
                const displayResult = fullResult.replace(/\n?ACTION_JSON:\{[\s\S]*?\}\s*$/m, '').trimEnd();
                if (_pendingUserMsg) state.lastConversation.push({ role: "user", content: _pendingUserMsg, ts: _pendingUserTs || Date.now() });
                state.lastConversation.push(_reply());
                state.lastScreenContext = scDisplay;
                if (!state.sessionStartTime) state.sessionStartTime = new Date().toISOString();
                if (textCmdHistoryContent) {
                  const _fileMeta2 = _docs.length
                    ? { name: _docs.length > 1 ? `${_docs.length} files` : _docs[0].name, type: (_docs.length === 1 && _docs[0].type) ? _docs[0].type : 'file' }
                    : (fileCtxForStream && fileCtxForStream.type !== 'image' && fileCtxForStream.name)
                      ? { name: fileCtxForStream.name, type: fileCtxForStream.type || 'file' }
                      : null;
                  const _imgThumb2 = (Array.isArray(attachImages) && attachImages[0] && attachImages[0].data)
                    ? _imageThumbFromBase64(attachImages[0].data)
                    : _imageThumbDataUrl(fileCtxForStream);
                  state.sessionMessages.push({ role: 'user', ts: Date.now(), content: textCmdHistoryContent, ...(_imgThumb2 ? { image: _imgThumb2 } : {}), ...(_fileMeta2 ? { attachedFile: _fileMeta2 } : {}), ...(_ctxChips.length ? { ctxChips: _ctxChips } : {}) });
                  state.sessionMessages.push(_reply());
                }
                _turnSaved = true;
                saveToChatHistory(scDisplay);
                if (matchedConv && command && fullResult) conversationMatcher.appendExchange(matchedConv.id, command, fullResult);
                sendToStrip("strip-stream-done", { result: displayResult, intent, paste: false, conversationHistory: state.lastConversation });
                _resumed = true;
                break;
              }
            }
          } catch {
            _streamInterrupted = true; // continuation request failed — retry
          }
          if (!_resumed && !_stale()) sendToStrip("strip-stream-reconnecting", {});
        }

        // Couldn't reconnect within the window — un-stick the UI with the partial.
        if (!_resumed && !_stale()) {
          const displayResult = fullResult.replace(/\n?ACTION_JSON:\{[\s\S]*?\}\s*$/m, '').trimEnd();
          if (_pendingUserMsg) state.lastConversation.push({ role: "user", content: _pendingUserMsg, ts: _pendingUserTs || Date.now() });
          state.lastConversation.push(_reply());
          _turnSaved = true;
          saveToChatHistory(scDisplay);
          sendToStrip("strip-stream-done", { result: displayResult, intent, paste: false, conversationHistory: state.lastConversation, interrupted: true });
        }
      }
    } catch (err) {
      // If aborted by user, clean up silently — don't show error
      if (_activeStreamAborted) return;
      sendToStrip("strip-stream-error", { message: err.message || "Something went wrong" });
    }
  });

  // ── THE REST OF AN ANSWER AT ITS LENGTH LIMIT (2026-11-09) ─────────────────
  // The strip's Continue (src/shared/cut-notice.js). The server goes on from
  // the thread's last answer (server/answerContinue.js: its request is the
  // server's own instruction, and the model's repeat of the last words is
  // taken out), the rest streams into the same bubble (conv-renderer
  // resumeStreamingBubble), and the thread's copy of the answer becomes the
  // whole of it, here and in the saved conversation. Typed or spoken, every
  // answer's Continue comes here: it is a click in the strip.
  //
  // What the rest of an answer can make, sent where the loop above sends it.
  // Lookups, web and photos never run for a continuation; its sources would
  // number from [1] again, so none are sent.
  function _forwardAnswerWork(event, sendToStrip) {
    switch (event.type) {
      case 'file_ready':
        sendToStrip('strip-file-ready', event.file);
        return true;
      case 'reminder_created':
        sendToStrip('strip-reminder-action', { action: event.type, reminder: event.reminder });
        state.sendToWindow(state.mainWindow, 'overlay-chat:reminder-action', { action: event.type, reminder: event.reminder });
        return true;
      case 'task_created': case 'task_updated': case 'task_stopped': case 'task_failed':
        sendToStrip('strip-task-action', { action: event.type, task: event.task || null, code: event.code || null, message: event.message || null });
        if (event.type !== 'task_failed') {
          state.sendToWindow(state.mainWindow, 'tasks:changed', {});
          try { require('./tasks').poke(); } catch {}
        }
        return true;
      case 'note_created': case 'note_updated': case 'note_deleted':
        sendToStrip('strip-note-action', { action: event.type, note: event.note });
        state.sendToWindow(state.mainWindow, 'overlay-chat:note-action', { action: event.type, note: event.note });
        require('./notes').broadcastNoteAction(event);
        return true;
      case 'dictionary_added':
        try { if (state.applyDictionaryServerAdd) state.applyDictionaryServerAdd(event.entry); } catch {}
        return true;
      case 'rule_suggested': case 'rule_created': case 'rule_updated': case 'rule_deleted':
        sendToStrip('strip-rule-action', { action: event.type, rule: event.rule });
        state.sendToWindow(state.mainWindow, 'overlay-chat:rule-action', { action: event.type, rule: event.rule });
        return true;
      case 'action':
        // A confirm-first action the rest of the answer proposed (an email to send).
        if (!require('./assistant').isAssistantAction(event.action)) sendToStrip('strip-action-pending', { action: event.action });
        return true;
      case 'premium_exhausted':
        sendToStrip('strip-premium-exhausted', { model: event.model, resetsAt: event.resetsAt, canBuy: !!event.canBuy });
        return true;
      default:
        return false;
    }
  }

  // The thread's copy of an answer, in both of main's lists.
  function _replaceAnswer(prior, whole) {
    for (const list of [state.lastConversation, state.sessionMessages]) {
      if (!Array.isArray(list)) continue;
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i] && list[i].role === 'assistant') {
          if (list[i].content === prior) list[i].content = whole;
          break;
        }
      }
    }
  }

  ipcMain.on("strip-continue-answer", async () => {
    const sendToStrip = (channel, data) => {
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) state.miniStripWindow.webContents.send(channel, data);
    };
    const conv = Array.isArray(state.lastConversation) ? state.lastConversation : [];
    const last = conv[conv.length - 1];
    if (!last || last.role !== 'assistant' || !String(last.content || '').trim()) {
      sendToStrip('strip-stream-error', { message: 'There is no answer here to continue.' });
      return;
    }
    _activeStreamAborted = false;
    _activeStreamReq = null;
    const _myGen = ++_streamGen;
    const prior = String(last.content);
    const _focus = require('../lib/focusTracker');
    const payload = {
      command: '',
      continueAnswer: true,
      conversationHistory: conv.map((m) => ({ role: m.role, content: m.content })),
      conversationId: state.currentChatSessionId || undefined,
      preferredModel: store.get('preferredModel') || 'auto',
      appName: _focus.getFocusedAppName(),
      styleSettings: store.get('styleSettings') || undefined,
      styleContext: _focus.focusedStyleContext(),
    };
    console.log(`[continue] the rest of a ${prior.length}-character answer`);
    let rest = '';
    let done = false;
    let failed = null;
    // The server's keep-alive, to the strip's stall timer (see strip-text-command).
    const _alive = () => { if (!_activeStreamAborted && _streamGen === _myGen) sendToStrip('strip-stream-alive', {}); };
    try {
      for await (const ev of streamAICommand(payload, undefined, { onAlive: _alive })) {
        if (ev.type === 'stream_req') {
          _activeStreamReq = ev.req;
          if (_activeStreamAborted) { try { _activeStreamReq.destroy(); } catch {} _activeStreamReq = null; }
          continue;
        }
        if (_activeStreamAborted || _streamGen !== _myGen) {
          if (_activeStreamReq) { try { _activeStreamReq.destroy(); } catch {} _activeStreamReq = null; }
          break;
        }
        if (ev.type === 'chunk') {
          rest += ev.content || '';
          sendToStrip('strip-stream-chunk', { chunk: ev.content || '' });
        } else if (ev.type === 'done') {
          done = true;
          const whole = prior + rest;
          _replaceAnswer(prior, whole);
          saveToChatHistory(state.lastScreenContext);
          sendToStrip('strip-stream-done', {
            result: whole.replace(/\n?ACTION_JSON:\{[\s\S]*?\}\s*$/m, '').trimEnd(),
            intent: null,
            paste: false,
            continued: true,
            cut: !!ev.cut,
            continuable: ev.continuable !== false,
            conversationHistory: state.lastConversation,
          });
        } else if (ev.type === 'error') {
          failed = { message: ev.error || ev.message || 'Something went wrong', code: ev.code || null };
          break;
        } else if (ev.type === 'interrupted') {
          failed = { message: 'The connection dropped before the rest came. Try again.' };
          break;
        } else {
          _forwardAnswerWork(ev, sendToStrip);
        }
      }
    } catch (e) {
      failed = { message: (e && e.message) || 'Something went wrong' };
    }
    if (done) return;
    if (_activeStreamAborted) {
      // Stopped: what arrived stays, as the strip shows it (cancelGeneration).
      if (rest) { _replaceAnswer(prior, prior + rest); saveToChatHistory(state.lastScreenContext); }
      return;
    }
    if (_streamGen !== _myGen) return;   // a newer command owns the strip
    sendToStrip('strip-stream-error', failed || { message: "That didn't finish. Try again." });
  });

  // Open a URL in the system's default browser (image grid links, the legal
  // pages on the consent checkbox) or the mail client (the support link on
  // the two-step reset screen). Nothing else: a file:// or custom scheme from
  // renderer content must never reach the shell.
  ipcMain.handle("open-external-url", (_, url) => {
    if (typeof url !== 'string') return;
    if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('mailto:')) {
      shell.openExternal(url).catch(() => {});
    }
  });

  ipcMain.on("strip:resume-media", () => {
    try { require('./pill').resumeMedia(); } catch {}
  });

  ipcMain.on("close-strip", () => {
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      // Shrink back into the pill. The chat stays (lib/stripChat.js): `tidy`
      // only drops what belonged to this opening, the attachment that main
      // drops below among it. This used to reset the conversation, and the
      // strip reopened on an empty chat.
      collapseStrip(store, { tidy: true });
    }
    // Save session to history (idempotent — dedup logic handles re-saves)
    saveToChatHistory(state.lastScreenContext);
    // Do NOT clear lastConversation — the next shortcut press continues the same thread.
    // Only the "New" button (discard) resets the conversation.
    state.lastScreenCapture = null;
    state.pendingFileContext = null;
  });

  // ─── Strip dynamic resize ─────────────────────────────────────────────────────

  // Window stays full-size. Strip CSS handles height transitions smoothly.
  // Click-through on transparent areas is handled by the renderer.
  // Authoritative view mode for the renderer to PULL on boot. Main owns
  // pillViewMode; the push (strip-view-mode / strip-morph) can be missed if the
  // renderer's deferred module bundle hasn't attached its listeners yet — under
  // load a boot-time auto-expand did exactly that and left an expanded WINDOW
  // rendering the collapsed pill. Pulling once at init reconciles it.
  ipcMain.handle("strip:get-view-mode", () => state.pillViewMode || 'collapsed');
  // Same reconcile for glass. The push is even easier to miss than the view
  // mode's — onGlass lives in the deferred bundle, so a first expand can apply
  // native glass before the listener exists. Missing it leaves the opaque
  // pre-glass fill up permanently and the strip looks like a flat dark box.
  ipcMain.handle("strip:get-glass", () => {
    // The renderer asks this exactly once, at init — which makes it the one
    // moment main KNOWS the strip is alive to hear a push. The tint push at
    // window-create raced this renderer's listener and lost (pushed before the
    // bundle ran), so the slider state is re-applied here, one tick later than
    // the reply so the listener registered in the same bundle tick has settled.
    setImmediate(() => {
      try {
        const backdrop = require('../lib/backdrop');
        require('../lib/windowManager').applyGlassTint(backdrop.GLASS_TINT.a);
      } catch {}
    });
    return !!state.stripGlass;
  });

  ipcMain.on("strip:set-height", () => {
    // DISABLED — THE STRIP IS ONE FIXED SIZE (windowManager PANEL_W × PANEL_H).
    // It no longer grows to fit its content; the content scrolls inside the
    // fixed box instead. This handler is kept as a no-op so the renderer's
    // existing auto-height calls are harmless rather than a missing-channel
    // error. Delete the renderer's set-height calls at leisure.
    return; // eslint-disable-line no-useless-return
  });

  // Copy to clipboard via Electron (works when window is unfocused on macOS)
  // Writes HTML too when the text has formatting, so rich editors render it;
  // unformatted text goes plain so it takes the editor's font (htmlIfFormatted).
  ipcMain.on("strip:copy-to-clipboard", (_, text) => {
    console.log(`[clipboard] strip:copy-to-clipboard — "${text.slice(0, 40)}..."`);
    const { clipboard } = require('electron');
    try {
      const { htmlIfFormatted } = require('../lib/markdownConvert');
      const html = htmlIfFormatted(text);
      if (html) clipboard.write({ text, html }); else clipboard.writeText(text);
    } catch {
      clipboard.writeText(text);
    }
  });

  // Forward mouse events: transparent areas pass through to apps behind.
  // forward:true is critical — it allows the renderer to still receive mousemove
  // events so it can detect when cursor enters the strip and re-enable interaction.
  // This also allows drag-and-drop events to reach the renderer.
  ipcMain.on("strip:set-ignore-mouse", (_, { ignore, forward }) => {
    if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return;
    state.miniStripWindow.setIgnoreMouseEvents(ignore, { forward: !!forward });
  });

  // Renderer reports currently displayed context-bar chips so pill streaming can read them.
  // When chips change, probe each new app to determine if it supports text extraction
  // or needs screenshot fallback. This avoids the slow try-then-fail path at command time.
  const _probedApps = new Map(); // hwnd/appName → 'text' | 'screenshot'

  ipcMain.on('strip:report-selected-apps', (_, apps) => {
    // Only user-PINNED apps count as an explicit selection for capture. The auto
    // "Screen Context" chip (autoFocus) must NOT enter selectedAppSpecs, or the
    // voice/pill path would read its stale-latched app/tab instead of the live
    // frontmost capture (the "everything is Google Meet" bug).
    state.selectedAppSpecs = Array.isArray(apps) ? apps.filter(a => a && !a.autoFocus) : [];
    // Whether the auto "Screen Context" chip is showing — the explicit "this
    // turn looks at my screen" signal. The typed path reads it from its own
    // payload; the voice path has no payload of chips, so it reads it here
    // (screenRef.followUpForGate).
    state.screenContextChipOn = Array.isArray(apps) && apps.some(a => a && a.autoFocus);

    // Probe new apps in the background
    for (const app of state.selectedAppSpecs) {
      const key = app.hwnd || app.appName;
      if (!key || _probedApps.has(key)) continue;

      // Mark as pending while probing
      _probedApps.set(key, 'pending');

      // Skip probing entirely — extractAccessibleText (Windows) and extractTextMac
      // both activate/focus browser tabs, which is disruptive during dictation.
      // Default to 'text' and let the actual extraction happen only at command time.
      const dn = app.displayName || app.name || app.appName || app.hwnd;
      _probedApps.set(key, 'text');
      console.log(`[probe] ${dn}: text (skipped probe)`);
    }
  });

  // Expose probe results so pill.js can check before extraction
  state.getAppExtractMode = (key) => _probedApps.get(key) || null;

  ipcMain.on("minimize-strip", () => {
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      // Shrink back into the pill instead of an instant hide (no reset —
      // matches the old behavior; this channel has no renderer caller today,
      // kept working for preload API completeness — see stripAPI.minimizeStrip).
      collapseStrip(store);
    }
  });

  // UWP icon extraction is now handled by lib/iconExtractor.js (native Win32 via koffi).

  // ─── All running apps (maintained by watcher, instant) ───────────────────────

  // None while a company's app lists no running apps (lib/companyPolicy.js).
  ipcMain.handle('app-context:get-all-apps', () => (require('../lib/companyPolicy').isOn('runningApps') ? (state.allRunningApps || []).map(a => ({ ...a })) : []));

  // ─── Connected displays (for the "Displays" picker section) ─────────────────
  ipcMain.handle('app-context:get-displays', () => {
    try {
      const { screen } = require('electron');
      const primaryId = screen.getPrimaryDisplay().id;
      return screen.getAllDisplays().map((d, i) => ({
        id: d.id,
        label: d.id === primaryId ? `Display ${i + 1} (Main)` : `Display ${i + 1}`,
        bounds: d.bounds,
        primary: d.id === primaryId,
      }));
    } catch { return []; }
  });

  // ─── Recent apps (instant, no AppleScript — used for fast first-render in picker) ──

  ipcMain.handle('app-context:get-recent-apps', () => {
    // Returns state.recentApps directly — already have icons from focus tracker.
    // The picker uses these to render immediately, then calls get-open-apps for full list.
    // NOT gated on running apps (lib/companyPolicy.js): the main composer's
    // screen-context chip takes its icon from the first of these. The pickers
    // leave them out of their lists themselves while running apps are off.
    return (state.recentApps || []).map(a => ({ ...a }));
  });

  // ─── Open apps picker (+ button in context bar) ───────────────────────────

  // Enumerate ALL running apps with icons — extracted from the IPC handler so
  // it can be warmed at startup and cached (see _refreshOpenAppsCache below).
  const _enumerateOpenApps = () => new Promise(async (resolve) => {
    if (process.platform === 'darwin') {
      try {
        const { getOpenAppsMac } = require('../lib/macCapture');
        const { macBrowserId, macRegularId } = require('../lib/focusTracker');
        const MAC_BROWSERS = new Set([
          'Google Chrome', 'Chromium', 'Brave Browser', 'Arc',
          'Opera', 'Vivaldi', 'Microsoft Edge', 'Safari', 'Firefox',
        ]);
        const macApps = await getOpenAppsMac();
        const appsWithIcons = macApps.map((a) => {
            // Use the same stable ID scheme as the focus tracker so picker chips
            // match auto-detected chips and pinnedAppIds works correctly.
            const id = MAC_BROWSERS.has(a.appName)
              ? macBrowserId(a.appName)
              : macRegularId(a.exePath);

            // Resolve the .app bundle path for icon lookup.
            // System Events sometimes returns just the app name (no path) on error,
            // so search standard macOS app directories when no .app path is found.
            const iconPath = (() => {
              const exePath = a.exePath || '';
              const bundleMatch = exePath.match(/^(.+?\.app)(\/|$)/);
              if (bundleMatch) {
                const p = bundleMatch[1];
                try { if (fs.existsSync(p)) return p; } catch {}
              }
              // exePath is just the app name — search standard locations
              const appName = a.appName || exePath;
              const homedir = process.env.HOME || os.homedir();
              const candidates = [
                `/Applications/${appName}.app`,
                `/System/Applications/${appName}.app`,
                `/System/Applications/Utilities/${appName}.app`,
                `${homedir}/Applications/${appName}.app`,
                `/Applications/Utilities/${appName}.app`,
              ];
              for (const c of candidates) {
                try { if (fs.existsSync(c)) return c; } catch {}
              }
              return null; // couldn't resolve — skip icon
            })();
            // The icon it already has, or none YET: see _fillOpenAppIcons.
            const iconDataUrl = (iconPath && state._appIconCache[iconPath]) || null;
            return { id, hwnd: null, exePath: a.exePath, iconPath, name: a.appName, displayName: a.title || a.appName, title: a.title, appName: a.appName, iconDataUrl };
        });
        // THE LIST DOES NOT WAIT FOR ICONS. It used to resolve every missing one
        // first, so after a launch or an update (nothing cached) the picker's
        // apps, and its browser tabs behind them, waited on every app's icon.
        _fillOpenAppIcons(appsWithIcons);
        return resolve(appsWithIcons);
      } catch (e) {
        return resolve([]);
      }
    }
    if (process.platform !== 'win32') return resolve([]);

    // Enumerate visible windows via native Win32 APIs (koffi) — instant, no PowerShell.
    let rawApps = [];
    try {
      const { getVisibleWindows } = require('../lib/winEnum');
      const allWindows = getVisibleWindows();
      const seen = new Set();
      const WIN_SYS = new Set([
        'explorer','searchhost','shellexperiencehost','startmenuexperiencehost',
        'runtimebroker','systemsettings','textinputhost','lockapp',
        'applicationframehost','searchapp','cortana','sihost','taskhostw',
        'dwm','csrss','winlogon','services','lsass','svchost',
        'conhost','dllhost','werfault','msedgewebview2',
      ]);
      for (const w of allWindows) {
        const lower = w.name.toLowerCase();
        if (OWN_APP_RE.test(lower)) continue;
        if (WIN_SYS.has(lower)) continue;
        if (seen.has(w.exePath)) continue;
        seen.add(w.exePath);

        // Derive a friendly name from the window title.
        // Most apps follow "Document - AppName" or "Page - AppName".
        // Extract the last segment after a dash/separator as the app name.
        const titleParts = w.title.split(/\s[-–—|\\]\s/);
        if (titleParts.length >= 2) {
          const lastPart = titleParts[titleParts.length - 1].trim();
          if (lastPart.length >= 2 && lastPart.length <= 30) {
            w.name = lastPart;
          }
        }
        // If title had no separator (single-part), use the title itself if short enough
        // (e.g. "Spotify Premium" → "Spotify Premium", "GitHub Desktop" → "GitHub Desktop")
        if (titleParts.length === 1 && w.title.length <= 30 && w.title.length >= 2) {
          w.name = w.title;
        }

        rawApps.push(w);
      }
    } catch (e) {
      console.log('[get-open-apps] winEnum failed:', e.message);
      return resolve([]);
    }

    {
        // Separate UWP apps (protected WindowsApps path) from regular apps.
        // app.getFileIcon() cannot access WindowsApps files due to ACL restrictions,
        // so UWP apps need the shell:AppsFolder approach.
        const uwpApps = rawApps.filter(a => a.exePath.toLowerCase().includes('\\windowsapps\\'));

        // Batch-fetch UWP icons via native Win32 APIs (koffi FFI — no PowerShell).
        const { getWindowIcons } = require('../lib/iconExtractor');
        const uncachedUwpApps = uwpApps.filter(a => !state._appIconCache[a.exePath]).map(a => ({ name: a.name, hwnd: a.hwnd, exePath: a.exePath }));
        let uwpIconMap = {};
        if (uncachedUwpApps.length > 0) {
          try { uwpIconMap = getWindowIcons(uncachedUwpApps); } catch {}
        }

        const { getIconForProcess } = require('../lib/uwpIcon');
        const appsWithIcons = await Promise.all(
          rawApps.map(async (a) => {
            const lowerPath = (a.exePath || '').toLowerCase();
            const isWinApps = lowerPath.includes('\\windowsapps\\');
            // The helper does GetProcessesByName, which needs the PROCESS image
            // name (olk, Spotify, SnippingTool) — NOT the friendly window title
            // (a.name is "Outlook" / "Super Slowed" / "Snipping Tool"). Derive it
            // from the exe path; fall back to a.name if there's no exe path.
            const exeBase = (a.exePath || '').split(/[\\/]/).pop() || '';
            const procName = exeBase.replace(/\.exe$/i, '') || a.name;
            // Office C2R: app.getFileIcon returns the GENERIC exe icon (icon
            // resources live behind the C2R virtual filesystem) — use the
            // window's real icon (WM_GETICON) first for these.
            const _OFFICE = new Set(['excel', 'winword', 'powerpnt', 'outlook', 'onenote', 'msaccess', 'mspub', 'visio', 'winproj']);
            const _isOffice = _OFFICE.has(procName.toLowerCase());
            let iconDataUrl = state._appIconCache[a.exePath] || null;
            let dbgSrc = iconDataUrl ? 'cache' : null;
            if (!iconDataUrl && _isOffice && a.hwnd) {
              try {
                const wi = require('../lib/iconExtractor').getWindowIconAsDataUrl(a.hwnd);
                if (wi) { iconDataUrl = wi; dbgSrc = 'WM_GETICON'; state._appIconCache[a.exePath] = wi; }
              } catch {}
            }
            if (!iconDataUrl) {
              // Packaged apps: prefer getIconForProcess (helper → authoritative
              // shell icon → manifest StoreLogo). The helper returns null for
              // non-packaged apps, so regular Win32 apps fall through to
              // app.getFileIcon. WM_GETICON is the last resort.
              const winIcon = uwpIconMap[a.name] || null;
              try {
                const r = await getIconForProcess(procName);
                if (r && r.iconDataUrl) { iconDataUrl = r.iconDataUrl; dbgSrc = 'helper'; }
              } catch {}
              if (!iconDataUrl && !isWinApps) {
                // Regular Win32 exe — the embedded file icon is correct & cheap.
                try {
                  const img = await app.getFileIcon(a.exePath, { size: 'large' });
                  if (img && !img.isEmpty()) { iconDataUrl = img.toDataURL(); dbgSrc = 'getFileIcon'; }
                } catch {}
              }
              if (!iconDataUrl && winIcon) { iconDataUrl = winIcon; dbgSrc = 'WM_GETICON'; }
              // Never cache an Office getFileIcon result — it's the generic exe
              // icon, and caching it would shadow the real window icon forever.
              if (iconDataUrl && !(_isOffice && dbgSrc === 'getFileIcon')) state._appIconCache[a.exePath] = iconDataUrl;
            }
            console.log(`[get-open-apps] icon name="${a.name}" proc="${procName}" winApps=${isWinApps} src=${dbgSrc || 'none'} exe="${a.exePath}"`);
            return { ...a, id: a.exePath, displayName: a.title || a.name, iconDataUrl };
          })
        );

        // Patch any recentApps chips that had no icon when first detected (UWP apps
        // fail app.getFileIcon in the focus tracker but succeed here via HWND).
        // Update them now and push to strip so the context bar reflects the correct icon.
        let recentAppsUpdated = false;
        for (const chip of state.recentApps) {
          if (!chip.iconDataUrl && chip.exePath && state._appIconCache[chip.exePath]) {
            chip.iconDataUrl = state._appIconCache[chip.exePath];
            recentAppsUpdated = true;
          }
        }
        if (recentAppsUpdated) {
          try { require('../lib/focusTracker').pushAppContextToStrip(); } catch {}
        }

        resolve(appsWithIcons);
    }
  });

  // Open-apps cache — stale-while-revalidate. A cold enumeration takes seconds
  // (AppleScript process listing on macOS, per-app icon extraction on both
  // platforms), which is why the picker showed a bare default row on its first
  // open after launch. Warm the cache shortly after boot and refresh it in the
  // background on every request: the picker's FIRST open already shows every
  // running app with icons, and later opens are instant with at most one
  // picker-open of staleness.
  let _openAppsRefreshing = null;
  // The icons the open-apps list went out without, resolved behind it
  // (lib/openAppIcons.js). Each lands on the list's own rows — the objects the
  // open-apps cache holds — is saved to disk like the focus tracker's, and goes
  // to the picker if it is open, which swaps it into the row in place. One
  // later found to be the system's stand-in is taken back (null → letter tile).
  function _fillOpenAppIcons(rows) {
    const { resolveMacAppIcon, takeStaleIconPaths } = require('../lib/macCapture');
    const ft = require('../lib/focusTracker');
    require('../lib/openAppIcons').fillMissingIcons(rows, {
      resolve: (iconPath) => resolveMacAppIcon(iconPath),
      persist: (iconPath, dataUrl) => ft.persistIcon(iconPath, dataUrl),
      takeStale: () => { const s = takeStaleIconPaths(); if (s.length) ft.dropStaleIcons(s); return s; },
      onIcon: (iconPath, dataUrl) => {
        for (const r of rows) if (r.iconPath === iconPath) r.iconDataUrl = dataUrl;
        const w = state.contextPickerWindow;
        if (w && !w.isDestroyed()) w.webContents.send('ctx:app-icon', { iconPath, iconDataUrl: dataUrl });
      },
    }).catch(() => {});
  }

  function _refreshOpenAppsCache() {
    if (_openAppsRefreshing) return _openAppsRefreshing;
    _openAppsRefreshing = _enumerateOpenApps()
      .then((data) => { state._openAppsCache = { ts: Date.now(), data }; return data; })
      .catch(() => (state._openAppsCache && state._openAppsCache.data) || [])
      .finally(() => { _openAppsRefreshing = null; });
    return _openAppsRefreshing;
  }

  ipcMain.handle('app-context:get-open-apps', () => {
    // A company's app with running apps off (an admin's choice, or the
    // person's, lib/companyPolicy.js): the + menu lists none. QuickMind's own
    // app always lists them.
    if (!require('../lib/companyPolicy').isOn('runningApps')) return [];
    const cached = state._openAppsCache;
    if (cached && Date.now() - cached.ts < 15000) return cached.data;
    if (cached && cached.data.length) {
      _refreshOpenAppsCache();     // serve the stale list instantly, refresh behind it
      return cached.data;
    }
    return _refreshOpenAppsCache(); // true cold start — first caller waits once
  });

  // Warm at launch (staggered so boot stays light) — this is what makes the
  // very first picker open show all running apps with icons on BOTH platforms.
  // Not while a company's app lists none (lib/companyPolicy.js).
  setTimeout(() => { if (require('../lib/companyPolicy').isOn('runningApps')) _refreshOpenAppsCache(); }, 4000);

  // ─── Browser tab list (for tab sub-picker in the + menu) ──────────────────

  // Find sqlite3.exe (for reading Chrome/Edge History to resolve URLs from titles)
  function _findSqlite3() {
    return new Promise(resolve => {
      exec('where sqlite3', { timeout: 2000, windowsHide: true }, (err, out) => {
        if (!err && out.trim()) return resolve(out.trim().split('\n')[0].trim());
        const candidates = [
          path.join('C:', 'msys64', 'ucrt64', 'bin', 'sqlite3.exe'),
          path.join('C:', 'msys64', 'mingw64', 'bin', 'sqlite3.exe'),
          path.join('C:', 'Program Files', 'SQLite', 'sqlite3.exe'),
          path.join(process.env.USERPROFILE || os.homedir(), 'AppData', 'Local', 'Programs', 'sqlite3.exe'),
        ];
        for (const c of candidates) {
          try { if (fs.existsSync(c)) return resolve(c); } catch {}
        }
        resolve(null);
      });
    });
  }

  // Query a SQLite db file; returns parsed JSON rows [{title,url}]
  // Uses execFile (no shell) so arguments are never interpreted by a shell — prevents
  // command injection via crafted browser tab titles containing backticks / $() / etc.
  function _sqliteQueryJson(exePath, dbPath, sql) {
    return new Promise(resolve => {
      execFile(exePath, ['-json', dbPath, sql],
        { timeout: 4000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, out) => {
          if (err || !out.trim()) return resolve([]);
          try { resolve(JSON.parse(out)); } catch { resolve([]); }
        }
      );
    });
  }

  // Given a list of titles, try to resolve canonical URLs from Chrome/Edge History.
  // Returns a Map<title, url> — prefers https:// entries and direct page URLs over redirects.
  async function _resolveUrlsFromHistory(titles) {
    const urlMap = new Map();
    if (!titles.length) return urlMap;

    const sqlite3 = await _findSqlite3();
    if (!sqlite3) return urlMap;

    const historyPaths = []; // { path, type: 'chromium' | 'firefox' | 'safari' }
    // Chromium-based browsers — different paths per platform
    const chromiumDirs = process.platform === 'darwin'
      ? [
          path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome'),
          path.join(os.homedir(), 'Library', 'Application Support', 'Microsoft Edge'),
          path.join(os.homedir(), 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser'),
        ]
      : (() => {
          const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
          return [
            path.join(localAppData, 'Google\\Chrome', 'User Data'),
            path.join(localAppData, 'Microsoft\\Edge', 'User Data'),
            path.join(localAppData, 'BraveSoftware\\Brave-Browser', 'User Data'),
          ];
        })();
    for (const udPath of chromiumDirs) {
      const profiles = ['Default'];
      try {
        const entries = fs.readdirSync(udPath);
        for (const e of entries) { if (/^Profile \d+$/i.test(e)) profiles.push(e); }
      } catch {}
      for (const profile of profiles) {
        const p = path.join(udPath, profile, 'History');
        try { if (fs.existsSync(p)) historyPaths.push({ path: p, type: 'chromium' }); } catch {}
      }
    }
    // Firefox — profiles stored in AppData/Roaming (Win) or ~/Library/Application Support (macOS)
    try {
      const ffBase = process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Application Support')
        : (process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'));
      const ffDir = path.join(ffBase, 'Mozilla', 'Firefox', 'Profiles');
      const ffProfiles = fs.readdirSync(ffDir);
      for (const p of ffProfiles) {
        const placesPath = path.join(ffDir, p, 'places.sqlite');
        try { if (fs.existsSync(placesPath)) historyPaths.push({ path: placesPath, type: 'firefox' }); } catch {}
      }
    } catch {}
    // Safari on macOS
    if (process.platform === 'darwin') {
      const safariHistPath = path.join(os.homedir(), 'Library', 'Safari', 'History.db');
      try { if (fs.existsSync(safariHistPath)) historyPaths.push({ path: safariHistPath, type: 'safari' }); } catch {}
    }

    for (const histEntry of historyPaths) {
      const tmp = path.join(os.tmpdir(), `qm_hist_${Date.now()}.db`);
      try {
        fs.copyFileSync(histEntry.path, tmp);
        const escaped = titles.map(t => `'${t.replace(/'/g, "''")}'`).join(',');

        // Different browsers use different schemas
        let selectQuery;
        if (histEntry.type === 'firefox') {
          selectQuery = `SELECT title, url FROM moz_places WHERE title IN (${escaped}) ORDER BY last_visit_date DESC`;
        } else if (histEntry.type === 'safari') {
          selectQuery = `SELECT v.title, i.url FROM history_visits v JOIN history_items i ON v.history_item = i.id WHERE v.title IN (${escaped}) ORDER BY v.visit_time DESC`;
        } else {
          selectQuery = `SELECT title, url FROM urls WHERE title IN (${escaped}) ORDER BY last_visit_time DESC`;
        }

        const rows = await _sqliteQueryJson(sqlite3, tmp, selectQuery);
        for (const row of rows) {
          const { title, url } = row;
          if (!title || !url) continue;
          if (urlMap.has(title)) continue; // already have best match
          // Prefer direct https:// URLs, skip Google redirect / email tracking URLs
          const isRedirect = url.includes('google.com/url?') || url.includes('links.email.');
          if (!isRedirect) urlMap.set(title, url);
        }
        // Second pass: accept redirect URLs for still-unresolved titles
        for (const row of rows) {
          const { title, url } = row;
          if (title && url && !urlMap.has(title)) urlMap.set(title, url);
        }

        // Third pass: single LIKE query for ALL unresolved titles using OR.
        // Use text before the first special separator (·, –, —, |, \) as the search prefix
        // to handle encoding differences between UIAutomation and Chrome History.
        const unresolved = titles.filter(t => !urlMap.has(t));
        if (unresolved.length) {
          const likeClauses = unresolved.map(t => {
            // Replace any non-ASCII chars with % wildcard to handle encoding
            // mismatches between UIAutomation output and Chrome History.
            // "Release ∩┐╜ SamiESK/QuickMind" → "Release % SamiESK%QuickMind%"
            const normalized = t.slice(0, 40)
              .replace(/'/g, "''")
              .replace(/%/g, '\\%')
              .replace(/_/g, '\\_')
              .replace(/[^\x20-\x7E]+/g, '%');  // non-printable-ASCII → wildcard
            return `title LIKE '${normalized}%' ESCAPE '\\'`;
          }).join(' OR ');
          let likeQuery;
          if (histEntry.type === 'firefox') {
            likeQuery = `SELECT title, url FROM moz_places WHERE (${likeClauses}) AND url LIKE 'https://%' ORDER BY last_visit_date DESC`;
          } else if (histEntry.type === 'safari') {
            likeQuery = `SELECT v.title, i.url FROM history_visits v JOIN history_items i ON v.history_item = i.id WHERE (${likeClauses.replace(/title/g, 'v.title')}) AND i.url LIKE 'https://%' ORDER BY v.visit_time DESC`;
          } else {
            likeQuery = `SELECT title, url FROM urls WHERE (${likeClauses}) AND url LIKE 'https://%' ORDER BY last_visit_time DESC`;
          }
          const likeRows = await _sqliteQueryJson(sqlite3, tmp, likeQuery);
          for (const row of likeRows) {
            // Match back to the unresolved title by comparing ASCII-only portions.
            const match = unresolved.find(t => {
              // Extract ASCII-only chars from both titles for comparison
              const tAscii = t.replace(/[^\x20-\x7E]/g, '').trim().slice(0, 30);
              if (tAscii.length < 8) return false;
              const rowAscii = (row.title || '').replace(/[^\x20-\x7E]/g, '').trim();
              return rowAscii.startsWith(tAscii);
            });
            if (match && row.url && !urlMap.has(match)) urlMap.set(match, row.url);
          }
        }
      } catch {}
      try { fs.unlinkSync(tmp); } catch {}
      if (urlMap.size >= titles.length) break;
    }

    return urlMap;
  }

  // Given a Map<title, url>, resolve favicons from Chrome's local Favicons DB.
  // Returns Map<url, dataUrl> — the actual PNG bitmap Chrome uses.
  async function _resolveFaviconsFromDb(urlMap) {
    const faviconMap = new Map();
    if (!urlMap.size) return faviconMap;

    const sqlite3 = await _findSqlite3();
    if (!sqlite3) return faviconMap;

    const chromiumFavDirs = process.platform === 'darwin'
      ? [
          path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome'),
          path.join(os.homedir(), 'Library', 'Application Support', 'Microsoft Edge'),
          path.join(os.homedir(), 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser'),
        ]
      : (() => {
          const la = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
          return [
            path.join(la, 'Google\\Chrome', 'User Data'),
            path.join(la, 'Microsoft\\Edge', 'User Data'),
            path.join(la, 'BraveSoftware\\Brave-Browser', 'User Data'),
          ];
        })();
    for (const udPath of chromiumFavDirs) {
      const profiles = ['Default'];
      try {
        const entries = fs.readdirSync(udPath);
        for (const e of entries) { if (/^Profile \d+$/i.test(e)) profiles.push(e); }
      } catch {}

      for (const profile of profiles) {
        const favPath = path.join(udPath, profile, 'Favicons');
        try { if (!fs.existsSync(favPath)) continue; } catch { continue; }

        const tmp = path.join(os.tmpdir(), `qm_fav_${Date.now()}.db`);
        try {
          fs.copyFileSync(favPath, tmp);
          const urls = [...new Set(urlMap.values())].filter(u => u && !faviconMap.has(u));
          if (!urls.length) continue;
          // Single batch query for all URLs — exact match
          const escaped = urls.map(u => `'${u.replace(/'/g, "''")}'`).join(',');
          // Chromium stores several sizes per favicon (16/32/48…). Order by width
          // DESC and keep the first row per page_url so we use the LARGEST bitmap
          // (crisp at the 26px display size on hi-DPI) instead of a random/tiny one.
          // width=0 means a scalable/any-size icon, so treat it as the largest.
          const rows = await _sqliteQueryJson(sqlite3, tmp,
            `SELECT im.page_url, hex(fb.image_data) as hex_data FROM icon_mapping im JOIN favicon_bitmaps fb ON fb.icon_id=im.icon_id WHERE im.page_url IN (${escaped}) AND fb.image_data IS NOT NULL ORDER BY (CASE WHEN fb.width=0 THEN 100000 ELSE fb.width END) DESC`
          );
          for (const row of rows) {
            if (row.page_url && row.hex_data && !faviconMap.has(row.page_url)) {
              const buf = Buffer.from(row.hex_data, 'hex');
              faviconMap.set(row.page_url, `data:image/png;base64,${buf.toString('base64')}`);
            }
          }
          // Origin-level DB fallback removed — it could return wrong favicons
          // (e.g., grabbing a random page's icon from the same domain).
          // Missing favicons are handled by Google's favicon service in the caller.
        } catch {}
        try { fs.unlinkSync(tmp); } catch {}
        if (faviconMap.size >= urlMap.size) break;
      }
      if (faviconMap.size >= urlMap.size) break;
    }

    // Firefox favicons — stored in favicons.sqlite alongside places.sqlite
    if (faviconMap.size < urlMap.size) {
      try {
        const ffDir = path.join(
          process.platform === 'win32'
            ? (process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
            : path.join(os.homedir(), 'Library', 'Application Support'),
          'Mozilla', 'Firefox', 'Profiles'
        );
        const ffProfiles = fs.readdirSync(ffDir);
        for (const p of ffProfiles) {
          const favPath = path.join(ffDir, p, 'favicons.sqlite');
          try { if (!fs.existsSync(favPath)) continue; } catch { continue; }
          const tmp = path.join(os.tmpdir(), `qm_fffav_${Date.now()}.db`);
          try {
            fs.copyFileSync(favPath, tmp);
            const urls = [...new Set(urlMap.values())].filter(u => u && !faviconMap.has(u));
            if (!urls.length) continue;
            const escaped = urls.map(u => `'${u.replace(/'/g, "''")}'`).join(',');
            // Largest icon per page (Firefox stores width on moz_icons; 0 = scalable).
            const rows = await _sqliteQueryJson(sqlite3, tmp,
              `SELECT p.page_url, hex(f.data) as hex_data FROM moz_pages_w_icons p JOIN moz_icons_to_pages ip ON ip.page_id = p.id JOIN moz_icons f ON f.id = ip.icon_id WHERE p.page_url IN (${escaped}) AND f.data IS NOT NULL ORDER BY (CASE WHEN f.width=0 THEN 100000 ELSE f.width END) DESC`
            );
            for (const row of rows) {
              if (row.page_url && row.hex_data && !faviconMap.has(row.page_url)) {
                const buf = Buffer.from(row.hex_data, 'hex');
                faviconMap.set(row.page_url, `data:image/png;base64,${buf.toString('base64')}`);
              }
            }
          } catch {}
          try { fs.unlinkSync(tmp); } catch {}
          if (faviconMap.size >= urlMap.size) break;
        }
      } catch {}
    }
    return faviconMap;
  }

  // Extracted so warmupBrowserTabs() can call it directly without going through IPC
  async function _fetchBrowserTabsWin(hwnd) {
    const safeHwnd = parseInt(hwnd, 10);
    if (!safeHwnd || isNaN(safeHwnd)) return [];

    const cacheKey = `tabs_${safeHwnd}`;
    const cached = state._tabCache?.[cacheKey];
    // Only treat the cache as a hit if it actually carries favicons. A titles-only
    // cache (written by the lightweight background preloader) would otherwise make
    // every tab fall back to the generic browser icon — re-resolve favicons instead.
    if (cached && Date.now() - cached.ts < 180000 && cached.data.some(t => t.favicon)) return cached.data;
    if (!state._tabCache) state._tabCache = {};

    const _parseTitles = (out) => (out && out.trim()) ? out.trim().split('\n').map(t => t.trim()).filter(Boolean) : [];
    // Signed native helper only (no powershell.exe → not flagged by EDR).
    // No PowerShell fallback — helper-only (EDR safety).
    let titles;
    const helperTabs = await require('../lib/uiaHelper').run('tabs', [String(safeHwnd)], { timeout: 8000, trim: false });
    if (helperTabs !== null) {
      titles = _parseTitles(helperTabs);
    } else {
      titles = [];
    }

    if (!titles.length) {
      // UIAutomation found nothing — browser is likely minimized and hides its
      // accessibility tree. Fall back to the window title, which always contains
      // the active tab name as "Tab Title - Browser Name".
      try {
        const { getWindowTitle } = require('../lib/winEnum');
        const winTitle = getWindowTitle(safeHwnd);
        if (winTitle) {
          const activeTab = winTitle
            .replace(/\s*[-\u2013\u2014]\s*(Google Chrome|Microsoft Edge|Firefox|Brave Browser|Opera|Vivaldi|Arc)\s*$/i, '')
            .trim();
          if (activeTab && activeTab !== winTitle) {
            const clean = activeTab.replace(/\s*[-\u2013\u2014]\s*Memory usage\s*[-\u2013\u2014]\s*\d+\s*MB\s*$/i, '');
            // Do NOT cache this — it's only the active tab from the window title.
            // Leave the cache empty so the next poll retries UIAutomation properly.
            return [{ title: clean, url: null, favicon: null, windowIndex: 1, tabIndex: 1 }];
          }
        }
      } catch {}
      return [];
    }

    // Strip Chrome's memory-saver badge (current: "High memory usage - 1.5 GB").
    const cleanTitles = titles.map(t => t.replace(/\s*[-–—]\s*(?:High\s+)?memory usage\s*[-–—]\s*[\d.,]+\s*[KMGT]?B\b/gi, '').trim());
    const allTitles = [...new Set([...cleanTitles, ...titles])];
    const urlMap = await _resolveUrlsFromHistory(allTitles);
    // The browser's own session file has the EXACT current URL for every open
    // tab — override the history-title guesses with it (fixes generic titles like
    // "Sign in – Google Accounts" that history can't disambiguate). Read-only.
    try {
      const { getOpenTabUrlsByTitle, urlForTitle } = require('../lib/browserSession');
      const sess = getOpenTabUrlsByTitle();
      if (sess && sess.size) {
        for (const t of allTitles) { const u = urlForTitle(sess, t); if (u) urlMap.set(t, u); }
      }
    } catch {}
    const faviconMap = await _resolveFaviconsFromDb(urlMap);

    const result = cleanTitles.map((title, i) => {
      const url = urlMap.get(title) || urlMap.get(titles[i]) || null;
      const favicon = url ? (faviconMap.get(url) || null) : null;
      return { title, url, favicon, _favSrc: favicon ? 'db' : null, windowIndex: 1, tabIndex: i + 1 };
    });

    const { fetchFavicon } = require('../lib/focusTracker');
    const { net } = require('electron');
    // Resolve a crisp favicon for a domain. DuckDuckGo's icon service returns the
    // site's real high-res icon (often the ~180px apple-touch-icon); Google's
    // service upscales tiny 16px favicons (blurry). Fetch both and keep the larger
    // image (byte length ≈ resolution) so the 26px slot renders sharp on hi-DPI.
    const fetchFaviconByDomain = async (domain) => {
      const urls = [
        `https://icons.duckduckgo.com/ip3/${domain}.ico`,
        `https://www.google.com/s2/favicons?domain=${domain}&sz=256`,
      ];
      let best = null, bestLen = 0;
      for (const u of urls) {
        try {
          const res = await net.fetch(u);
          if (!res.ok) continue;
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length < 100) continue; // skip empty/placeholder responses
          if (buf.length > bestLen) {
            bestLen = buf.length;
            const mime = buf[0] === 0x89 ? 'image/png'
                       : buf[0] === 0xFF ? 'image/jpeg'
                       : buf[0] === 0x47 ? 'image/gif'
                       : 'image/x-icon';
            best = `data:${mime};base64,${buf.toString('base64')}`;
          }
        } catch {}
      }
      return best;
    };

    const { domainFromTitle } = require('../lib/titleDomainHints');
    // Generic page-section words that are NOT brand names — guessing "<word>.com"
    // for these lands on unrelated squatter sites (e.g. "Sign in – Google Accounts"
    // → accounts.com, a skull logo). Skip them in the naive word-guess.
    const GENERIC_TITLE_WORDS = new Set([
      'sign', 'signin', 'login', 'logon', 'account', 'accounts', 'auth', 'oauth',
      'home', 'dashboard', 'welcome', 'inbox', 'mail', 'email', 'app', 'apps',
      'portal', 'settings', 'profile', 'search', 'index', 'page', 'online',
      'new', 'tab', 'untitled', 'loading', 'redirecting', 'continue', 'verify',
    ]);
    // Pull a bare hostname out of a title that is itself a URL/domain, e.g.
    // "robertsspaceindustries.com/en/enlist?referral=…" → robertsspaceindustries.com.
    const hostFromTitle = (title) => {
      const m = (title || '').match(/(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[\/?#]|$)/i);
      return m ? m[1].toLowerCase() : null;
    };
    const missingIdxs = result.map((r, i) => !r.favicon ? i : -1).filter(i => i >= 0);
    if (missingIdxs.length > 0) {
      await Promise.all(missingIdxs.map(async (idx) => {
        try {
          const url = result[idx].url;
          if (url && !url.startsWith('file:')) {
            const icon = await fetchFavicon(url);
            if (icon) { result[idx].favicon = icon; result[idx]._favSrc = 'fetch(url)'; return; }
          }
          const title = result[idx].title;
          // Title that is itself a URL/domain → use its real host (no guessing).
          const host = hostFromTitle(title);
          if (host) {
            const icon = await fetchFaviconByDomain(host);
            if (icon) { result[idx].favicon = icon; result[idx]._favSrc = 'host-in-title'; return; }
          }
          // Known-brand title → canonical domain (Google/GitHub/Outlook/…). This
          // is reliable, so try it before guessing domains from raw title words.
          const hinted = domainFromTitle(title);
          if (hinted) {
            const icon = await fetchFaviconByDomain(hinted);
            if (icon) { result[idx].favicon = icon; result[idx]._favSrc = 'hint'; return; }
          }
          const parts = title.split(/[^a-zA-Z0-9]+/).filter(p => p.length >= 3).reverse();
          for (const part of parts) {
            const clean = part.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (clean.length < 3 || clean.length > 20) continue;
            if (GENERIC_TITLE_WORDS.has(clean)) continue; // not a brand → would mis-resolve
            const icon = await fetchFaviconByDomain(clean + '.com');
            if (icon) { result[idx].favicon = icon; result[idx]._favSrc = `word-guess(${clean})`; return; }
          }
        } catch {}
      }));
    }

    for (const r of result) {
      console.log(`[tabs] title="${(r.title || '').slice(0, 48)}" url="${(r.url || '').slice(0, 60)}" favSrc=${r._favSrc || 'none'}`);
    }

    state._tabCache[cacheKey] = { data: result, ts: Date.now() };
    return result;
  }

  const FAVICON_BUDGET_MS = 250;
  ipcMain.handle('app-context:get-browser-tabs', async (_, { appName, hwnd }) => {
    if (!require('../lib/companyPolicy').isOn('runningApps')) return [];
    if (process.platform === 'darwin') {
      try {
        const { getBrowserTabsMac } = require('../lib/macCapture');
        const { fetchFavicon } = require('../lib/focusTracker');
        const tabs = await getBrowserTabsMac(appName);
        // FAVICONS MUST NOT HOLD THE LIST BACK. This used to await every tab's
        // favicon download before answering, so on a first launch — nothing
        // cached — a browser with many tabs showed nothing for seconds, and the
        // tabs seemed to be missing. Cached icons are applied at once; the rest
        // get FAVICON_BUDGET_MS and then keep downloading into the cache for
        // next time. A tab still without one is filled in by the picker window,
        // which asks for its page's icon (app-context:get-favicon, below) and
        // swaps it into the row when it lands; the in-strip fallback popover
        // draws it from tab.url.
        const pending = Promise.all(tabs.map(async (tab) => {
          if (tab.url && !tab.favicon) {
            try {
              const icon = await fetchFavicon(tab.url);
              if (icon) tab.favicon = icon;
            } catch {}
          }
        }));
        await Promise.race([pending, new Promise((r) => setTimeout(r, FAVICON_BUDGET_MS))]);
        return tabs.map((t) => ({ ...t }));
      } catch { return []; }
    }

    return _fetchBrowserTabsWin(hwnd);
  });

  // One page's favicon, for a picker row whose tab came back without one. The
  // same cached fetchFavicon the Screen Context chip uses, so the row and the
  // chip show the same icon, and a download the tab lookup already started is
  // joined rather than repeated. Web pages only: the "host" of a chrome:// or
  // file:// URL is not a site with an icon to fetch.
  ipcMain.handle('app-context:get-favicon', async (_, pageUrl) => {
    try {
      const u = new URL(String(pageUrl || ''));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return (await require('../lib/focusTracker').fetchFavicon(u.href)) || null;
    } catch { return null; }
  });

  // Why a browser came back with no tabs, so the picker can say so instead of
  // leaving it out: 'denied' (Automation refused), 'waiting' (macOS's prompt
  // not answered yet), 'ok' / 'error'. Never prompts. Windows needs no consent.
  ipcMain.handle('app-context:browser-tabs-access', (_, appName) => {
    if (process.platform !== 'darwin') return 'ok';
    try { return require('../lib/macCapture').browserTabsAccess(String(appName || '')); } catch { return 'error'; }
  });

  // The picker's "Allow" on that row. Not asked yet → macOS's own prompt (and
  // wait for the answer); refused → Privacy & Security → Automation, the only
  // place a refusal can be undone. Resolves with the new access state.
  ipcMain.handle('app-context:allow-browser-tabs', async (_, appName) => {
    if (process.platform !== 'darwin') return 'ok';
    const name = String(appName || '');
    try {
      const auto = require('../lib/automationPermission');
      const key = auto.APP_NAME_KEYS[name];
      const st = key ? auto.check(auto.TARGETS[key].bundleId) : 'unknown';
      if (key && st === 'not-determined') await auto.requestPrompt(key);
      else if (st !== 'granted') require('../lib/settingsPane').openPrivacyPane('Privacy_Automation');
      return require('../lib/macCapture').browserTabsAccess(name);
    } catch { return 'error'; }
  });

  // Expose for warmupBrowserTabs() which runs outside register()
  _fetchBrowserTabsWinFn = _fetchBrowserTabsWin;

  ipcMain.on("replace-selection", (_, { text, fromAnswer } = {}) => {
    if (typeof text !== "string" || !text.trim()) return;

    // NEVER paste into ourselves. If the mini strip currently owns keyboard focus,
    // the command was typed INTO the strip, and Ctrl+V there would land in the
    // strip's own "Ask anything" input.
    //
    // An ANSWER marked for pasting still goes somewhere: the app the strip was
    // opened over, the one the user was writing in (state.lastFocusedApp, which
    // never names QuickMind). Typed or spoken, the same request pastes the same
    // way (ADR 0039): "fix this email" typed into the strip came back with the
    // corrected email and pasted nowhere. The paste below brings that app to the
    // front first, as it does for a voice command's origin. With no app known,
    // nothing is pasted, as before.
    const _stripWin = state.miniStripWindow;
    if (_stripWin && !_stripWin.isDestroyed() && _stripWin.isFocused()) {
      const _behind = fromAnswer ? state.lastFocusedApp : null;
      if (!_behind || !(_behind.app || _behind.hwnd)) {
        console.log('[paste] skipped — mini strip has focus (typed command; nothing external to paste into)');
        try { state.sendToWindow(_stripWin, 'strip-paste-result', { pasted: false }); } catch {}
        return;
      }
      // Windows records the window, not its name: the name (for the paste's
      // formatting) comes from the app watcher's list, as a voice origin's does.
      const _named = _behind.app || ((state.recentApps || []).find((a) => a && String(a.hwnd) === String(_behind.hwnd)) || {}).displayName || '';
      state.cmdOriginTarget = {
        hwnd: _behind.hwnd || null,
        focusedControl: _behind.focusedControl || null,
        app: _named,
        ts: Date.now(),
      };
      console.log(`[paste] typed in the strip: pasting the answer into "${_named || `hwnd ${_behind.hwnd}`}", the app behind it`);
    }

    state.clipboardBusy = true;

    // Paste target: the field the user was in when they ISSUED the command —
    // not whatever happens to be focused when the stream finishes. The user
    // fires "summarize and write a reply" and can walk away; the text still
    // lands in the original field (snapshot taken at command start).
    const _origin = (state.cmdOriginTarget && Date.now() - state.cmdOriginTarget.ts < 5 * 60 * 1000)
      ? state.cmdOriginTarget : null;

    // ── A SNAPSHOT BELONGS TO ONE COMMAND, AND IS SPENT ONCE IT LANDS ─────────
    //
    // It was never cleared, and the only limit on reuse was that five-minute
    // age check. Both snapshots are taken at a VOICE command's start
    // (lib/shortcuts.js, ipc/pill.js); a command TYPED into the strip takes
    // none. So the second command silently inherited the first one's target.
    //
    // In a messaging app that is not an abstract staleness bug, it is a message
    // sent to the wrong person: reply to one contact, switch to another, click
    // their box, ask for a reply — and the paste re-focuses the FIRST contact's
    // window (the snapshot carries an hwnd) and types there. The user watches
    // the app jump back to a conversation they had left.
    //
    // Consuming it here restores the intent exactly. The snapshot still covers
    // the command that created it, walk-away included — that paste is THIS one.
    // A later command with no snapshot of its own falls through to live focus
    // below, which is the right answer for "I just clicked into this box".
    state.cmdOriginTarget = null;

    // Convert markdown to the target app's native format before pasting.
    const appName = (_origin && _origin.app) || (() => {
      try {
        // Live focused app name (legacy fallback when no origin snapshot exists)
        const pill = require('./pill');
        const name = pill.getFocusedAppName();
        if (name) return name;
      } catch {}
      // Fallback: check recentApps for a non-QuickMind app
      const apps = (state.recentApps || []).filter(a => !OWN_APP_RE.test(a.displayName || ''));
      return apps[0]?.displayName || '';
    })();
    const _program = _pasteProgram(_origin, appName);
    const { text: convertedText, html, mode } = convertForApp(text, appName, { program: _program });
    console.log(`[paste] markdown convert: mode=${mode} app="${appName}" program="${_program}" html=${!!html}`);
    // The app the macOS paste brings to the front: the one that owns that
    // window, since `appName` is often its title (lib/macPasteTarget.js).
    const _pasteApp = process.platform === 'darwin'
      ? require('../lib/macPasteTarget').appToActivate(appName, { recentApps: state.recentApps, lastFocusedApp: state.lastFocusedApp })
      : '';

    const savedClipboard = clipboard.readText() || "";
    console.log(`[clipboard] strip:replace-selection — writing "${convertedText.slice(0, 40)}..." (html=${!!html})`);
    if (html) {
      clipboard.write({ text: convertedText, html });
    } else {
      clipboard.writeText(convertedText);
    }

    // Read strip settings
    const stripSettings = store.get("stripSettings", {});
    const alwaysShow  = stripSettings.alwaysShow  ?? store.get("stripAlwaysShow",  false);
    const autoDismiss = stripSettings.autoDismiss  ?? store.get("stripAutoDismiss", true);

    // Temporarily drop the strip below other windows so the target app gets focus
    // for the paste. This avoids the jarring hide → show cycle.
    const win = state.miniStripWindow;
    if (win && !win.isDestroyed()) {
      win.setAlwaysOnTop(false);
    }

    // Restore the user's clipboard + bring the strip back on top. Run AFTER the
    // paste keystroke has landed, so we never restore before the target reads it.
    const _restoreAfterPaste = () => {
      console.log(`[clipboard] strip:replace-selection — restoring saved clipboard`);
      clipboard.writeText(savedClipboard);
      state.clipboardBusy = false;
      if (win && !win.isDestroyed()) {
        // skipTransformProcessType: without it every one of these calls runs an
        // app-WIDE accessory demotion (Dock icon blink + hidden overlay). No
        // isAlwaysOnTop() gate here — this runs right after the intentional
        // setAlwaysOnTop(false) drop above, so it's a real transition.
        if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
        win.setAlwaysOnTop(true, 'screen-saver', 1);
        if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      }
    };

    // Paste failed or can't land: keep OUR text on the clipboard (deliberately
    // no restore — that's the user's manual recovery), bring the strip back,
    // and say so instead of showing a false "✓ Pasted".
    const _failPaste = (reason, label) => {
      state.clipboardBusy = false;
      if (win && !win.isDestroyed()) {
        if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
        win.setAlwaysOnTop(true, 'screen-saver', 1);
        // setAlwaysOnTop resets NSWindow.collectionBehavior (drops
        // canJoinAllSpaces) — the trailing all-Spaces call undoes that reset,
        // same bracket as _restoreAfterPaste. Without it a failed paste left
        // the strip durably pinned to one Space.
        if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      }
      try { state.sendToWindow(_stripWin, 'strip-paste-result', { pasted: false, copied: true }); } catch {}
      try { require('../lib/clipboard').notifyPasteFailed(label || _pasteApp || appName, reason); } catch {}
    };
    const _confirmPaste = () => {
      try { state.sendToWindow(_stripWin, 'strip-paste-result', { pasted: true }); } catch {}
    };

    setTimeout(() => {
      if (process.platform === 'darwin') {
        (async () => {
          // macOS: activate the target app (the strip can't send Win32 keys), then Cmd+V.
          // Needs Accessibility permission, same as dictation paste. Restore the
          // clipboard only after osascript returns (the paste has landed).
          // The APP, never `appName` itself: that label is often a window title
          // (in Messages, the conversation's name), and `tell application
          // "<a title>"` fails before the keystroke is ever sent
          // (lib/macPasteTarget.js).
          // A browser comes back on the TAB the command came from
          // (lib/pasteOrigin.js): that tab is selected and pasted into in one
          // script, and a tab that is gone gets no paste. Bringing the browser
          // back alone showed the tab the user had moved to, and pasted there.
          const po = require('../lib/pasteOrigin');
          const plan = await po.macPastePlan(_origin, { pasteApp: _pasteApp, recentApps: state.recentApps });
          if (plan.kind === 'hold') {
            console.log(`[paste] origin tab "${plan.label}" is not showing and cannot be put back — not pasting`);
            _failPaste(plan.reason, plan.label);
            return;
          }
          const safeApp = _pasteApp.replace(/[\\"/]/g, '');
          const activateCmd = safeApp
            ? `tell application "${safeApp}" to activate`
            : `tell application "System Events" to set frontmost of (first application process whose frontmost is true) to true`;
          const args = plan.kind === 'tab'
            ? ['-e', plan.script]
            : ['-e', activateCmd, '-e', 'delay 0.03', '-e', 'tell application "System Events" to keystroke "v" using command down'];
          require('child_process').execFile('osascript', args, { timeout: plan.kind === 'tab' ? 5000 : 3000 },
            (err, out) => {
              if (err) {
                console.log(`[paste] macOS Cmd+V failed: ${err.message}`);
                _failPaste(require('../lib/macPasteTarget').pasteFailureReason(`${err.message} ${err.stderr || ''}`));
                return;
              }
              if (plan.kind === 'tab') {
                const r = po.restoreResult(out);
                if (r === 'gone' || r === 'moved') {
                  console.log(`[paste] origin tab "${plan.label}" is ${r} — not pasting`);
                  _failPaste(po.GONE_REASON, plan.label);
                  return;
                }
                if (r !== 'pasted') {
                  console.log(`[paste] macOS tab paste failed: ${String(out).trim()}`);
                  _failPaste(require('../lib/macPasteTarget').pasteFailureReason(String(out)), plan.label);
                  return;
                }
              }
              console.log(`[paste] macOS Cmd+V into "${plan.kind === 'tab' ? `${_origin.browser}: ${plan.label}` : (safeApp || 'frontmost')}"`);
              _confirmPaste();
              setTimeout(_restoreAfterPaste, 300);
            }
          );
        })();
      } else {
        (async () => {
          // Re-focus the ORIGIN window/field first (the user may have moved on
          // while the AI wrote) — SendInput types into whatever is focused, so
          // without this the paste lands in the wrong app or nowhere.
          if (_origin && _origin.hwnd) {
            try {
              require('../lib/winFocus').focusWindow(_origin.hwnd, _origin.focusedControl);
              await new Promise(r => setTimeout(r, 180)); // let focus settle
            } catch (e) { console.warn('[paste] origin refocus failed:', e.message); }
          }
          // The window is back; its TAB may not be (lib/pasteOrigin.js). A
          // browser window shows whichever tab the user moved to: switch it
          // back to the one the command came from, or paste nothing.
          if (_origin && _origin.hwnd && _origin.tabTitle) {
            const po = require('../lib/pasteOrigin');
            const wc = require('../lib/winCapture');
            const showing = wc.getActiveTabTitle(_origin.hwnd);
            if (!po.sameTab(_origin.tabTitle, showing)) {
              console.log(`[paste] origin tab "${_origin.tabTitle}" is behind "${showing}" — switching back`);
              try { await wc.activateTab(_origin.hwnd, _origin.tabTitle); } catch (e) { console.warn('[paste] tab switch failed:', e.message); }
              await new Promise(r => setTimeout(r, 250));
              if (!po.sameTab(_origin.tabTitle, wc.getActiveTabTitle(_origin.hwnd))) {
                _failPaste(po.GONE_REASON, _origin.tabTitle);
                return;
              }
              try {
                require('../lib/winFocus').focusWindow(_origin.hwnd, _origin.focusedControl);
                await new Promise(r => setTimeout(r, 120));
              } catch (e) { console.warn('[paste] origin refocus failed:', e.message); }
            }
          }
          // Pre-flight: UIA authoritatively reporting NOT-editable means Ctrl+V
          // would vanish into a read-only surface — don't fake success. When the
          // command-time pre-probe (run while the user spoke) already confirmed
          // the origin field editable AND we just refocused that exact field,
          // skip the ~400ms probe here entirely.
          let editable = null;
          if (_origin && _origin.hwnd && _origin.editable === true) {
            editable = true;
            console.log('[paste] editability pre-probed at command time — skipping post-stream probe');
          } else {
            try { editable = await require('../lib/winFocus').isFocusedControlEditableUIA(); } catch {}
          }
          if (editable === false) { _failPaste('The focused field is not editable.'); return; }
          let sent = false;
          try {
            sent = require('../lib/winFocus').sendCtrlV();
            console.log(`[paste] sendCtrlV → ${sent}`);
          } catch (e) {
            console.log('[paste] sendCtrlV error:', e.message);
          }
          if (!sent) { _failPaste('Windows blocked the keystroke (admin window?).'); return; }
          _confirmPaste();
          setTimeout(_restoreAfterPaste, 400);
        })();
      }
    }, 150);
  });
}

// ── Win32 browser tab background poller ───────────────────────────────────────
// Refreshes the _fetchBrowserTabsWin cache every 90 s so the picker always
// gets an instant cache hit — UIAutomation never runs during picker interaction.
const _POLL_BROWSERS = new Set(['chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi', 'arc']);

async function _runBrowserTabPoll(primeAll = false) {
  if (state._browserTabsBusy) return;
  if (!_fetchBrowserTabsWinFn) return;
  // A company's app with running apps off (lib/companyPolicy.js): the + menu
  // lists none, so nothing reads the browsers' tabs behind it either.
  if (!require('../lib/companyPolicy').isOn('runningApps')) return;

  let browserWindows;
  try {
    const { getVisibleWindows } = require('../lib/winEnum');
    // Skip minimized windows — UIAutomation can't read their tab strip, and
    // restoring them programmatically would cause visible open/close flicker.
    browserWindows = getVisibleWindows().filter(w => _POLL_BROWSERS.has(w.name.toLowerCase()) && w.width > 0 && w.height > 0);
  } catch { return; }

  // Each browser window costs a PowerShell UIAutomation spawn (~0.5-1s CPU
  // spike). Only poll windows the user actually focused recently — idle
  // browsers keep their last cached tabs, and the cache refreshes the moment
  // they're focused again (syncBrowserTabWin). This is what keeps background
  // polling from causing periodic system-wide input stutter.
  //
  // EXCEPTION — primeAll (the one bootstrap poll at +10s): on a fresh launch
  // _browserFocusTimes is empty, so this filter excluded EVERY browser and the
  // first poll did nothing — the picker's Browser Tabs section stayed empty
  // until a focus + the next 90s tick (~100s after launch).
  if (!primeAll) {
    const RECENT_FOCUS_MS = 10 * 60 * 1000;
    const focusTimes = state._browserFocusTimes || {};
    const now = Date.now();
    browserWindows = browserWindows.filter(w => (now - (focusTimes[w.hwnd] || 0)) < RECENT_FOCUS_MS);
  }

  if (!browserWindows.length) return;

  state._browserTabsBusy = true;
  console.log(`[tabPoller] polling ${browserWindows.length} browser(s)`);
  try {
    for (const bw of browserWindows) {
      try {
        const result = await _fetchBrowserTabsWinFn(bw.hwnd);
        console.log(`[tabPoller] ${(result || []).length} tabs cached for ${bw.name} hwnd=${bw.hwnd}`);
      } catch {}
    }
  } catch {}
  state._browserTabsBusy = false;
}

async function startWin32BrowserTabsPoller() {
  if (process.platform !== 'win32') return;

  // Focus-triggered warm-up: focusTracker calls this the moment a browser
  // window gains focus. If that window's tab cache is cold or stale, fetch
  // now (debounced 1.5s against alt-tab flurries) instead of waiting for the
  // next 90s tick — focusing a browser used to record a timestamp and then
  // show nothing for up to 90 seconds.
  state._pokeBrowserTabPoll = (hwnd) => {
    if (!require('../lib/companyPolicy').isOn('runningApps')) return;
    const key = `tabs_${parseInt(hwnd, 10)}`;
    const cached = state._tabCache?.[key];
    if (cached && Date.now() - cached.ts < 90000) return; // fresh — the poller has it
    clearTimeout(state._pokeTabTimer);
    state._pokeTabTimer = setTimeout(() => {
      if (state._browserTabsBusy || !_fetchBrowserTabsWinFn) return;
      state._browserTabsBusy = true;
      _fetchBrowserTabsWinFn(hwnd)
        .then(r => console.log(`[tabPoller] focus warm-up: ${(r || []).length} tabs cached for hwnd=${hwnd}`))
        .catch(() => {})
        .finally(() => { state._browserTabsBusy = false; });
    }, 1500);
  };

  // First poll deferred to 10s — the UIA tab enumeration spawns PowerShell
  // (CPU-heavy JIT), and launch already runs the renderer load + focus tracker.
  // Staggering keeps startup light so system input stays responsive.
  // primeAll: poll every visible browser once, bypassing the focused-recently
  // filter (empty on a fresh launch), so the picker is warm from the start.
  await new Promise(r => setTimeout(r, 10000));
  await _runBrowserTabPoll(true);
  // Idle-gated + jittered: tab enumeration spawns PowerShell — pure waste while
  // the user is away, and the focus warm-up above covers their return instantly.
  const { idleAwareInterval } = require('../lib/idleGate');
  idleAwareInterval('tabPoller', () => _runBrowserTabPoll(), 90000);
}

module.exports = { register, startWin32BrowserTabsPoller };
