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
const OWN_APP_RE = require('../lib/ownApp').anyRe();

let _fetchBrowserTabsWinFn = null;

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

function _pasteProgram(origin, appName) {
  if (process.platform !== 'win32') return appName;
  const hwnd = (origin && origin.hwnd) || state.lastFocusedApp?.hwnd || null;
  const chip = hwnd && (state.recentApps || []).find(a => a.hwnd === hwnd);
  return (chip && chip.exePath) || '';
}

function register(deps) {
  const { store, conversationMatcher, streamAICommand, checkHealth, saveToChatHistory } = deps;

  ipcMain.on('mic-permission-denied', () => {
    try { require('../lib/permissionGuard').explain('microphone'); } catch {}
  });

  ipcMain.on('strip:dictation-target', (_e, live) => {
    state.stripNoteIsDictationTarget = !!live;
  });

  ipcMain.on('strip:mic-started', () => {
    try { require('../lib/permissionGuard').guard('microphone'); } catch {}
    state.stripMicRecording = true;
    try { require('./pill').pauseMedia(); } catch {}
    state.sendToWindow(state.miniStripWindow, 'pill-strip-mic-active');
    state.sendToWindow(state.mainWindow, 'strip-mic-active');
  });
  ipcMain.on('strip:mic-stopped', () => {
    state.stripMicRecording = false;
    state.sendToWindow(state.miniStripWindow, 'pill-strip-mic-idle');
    state.sendToWindow(state.mainWindow, 'strip-mic-idle');
  });
  ipcMain.on('strip:pill-stop', () => {
    state.sendToWindow(state.miniStripWindow, 'hands-free-stop');
  });
  ipcMain.on('strip:pill-cancel', () => {
    state.sendToWindow(state.miniStripWindow, 'pill-cancel-via-escape');
  });
  ipcMain.on('strip:audio-level', (_, level) => {
    state.sendToWindow(state.miniStripWindow, 'pill-audio-level', level);
  });
  ipcMain.on('strip:open-overlay-view', (_, viewId) => {
    if (activateMainWindow()) {
      state.mainWindow.webContents.send('navigate-to-view', viewId);
    }
  });

  ipcMain.on('pill:open-meeting', (_, meetingId) => {
    if (activateMainWindow()) {
      state.mainWindow.webContents.send('open-meeting', meetingId);
    }
  });

  ipcMain.on('strip:open-task', (_, ref) => {
    try { require('./tasks').openRef(ref); } catch (e) { console.warn('[tasks] open from strip failed:', e.message); }
  });

  ipcMain.on('strip:open-note', (_, noteId) => {
    if (activateMainWindow()) {
      state.mainWindow.webContents.send('open-note', noteId);
    }
  });

  ipcMain.on('strip:open-rules-tab', () => {
    if (activateMainWindow()) {
      state.mainWindow.webContents.send('open-rules-tab');
    }
  });

  ipcMain.on('overlay:mic-started', () => {
    try { require('../lib/permissionGuard').guard('microphone'); } catch {}
    state.overlayMicActive = true;
    try { require('./pill').pauseMedia(); } catch { }
    state.sendToWindow(state.miniStripWindow, 'overlay-mic-active');
  });
  ipcMain.on('overlay:mic-stopped', () => {
    state.overlayMicActive = false;
    try { require('./pill').resumeMedia(); } catch { }
    state.sendToWindow(state.miniStripWindow, 'overlay-mic-idle');
  });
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

  let _activeStreamAborted = false;
  let _activeStreamReq = null;
  let _streamGen = 0;
  ipcMain.on("strip:cancel-stream", () => {
    _activeStreamAborted = true;
    if (_activeStreamReq) {
      try { _activeStreamReq.destroy(); } catch {}
      _activeStreamReq = null;
    }
    state.activeAiStreamAborted = true;
    state.aiStreamAbortedTurn = state.pillTurnSeq;
    if (state.activeAiStreamReq) {
      try { state.activeAiStreamReq.destroy(); } catch {}
      state.activeAiStreamReq = null;
    }
  });

  ipcMain.on("strip-text-command", async (_, { command, screenContext, conversation, conversationId, selectedApps, pinnedMeetings, preferredModel, attachFile, attachFiles, attachImages }) => {
    _activeStreamAborted = false;
    _activeStreamReq = null;
    const _myGen = ++_streamGen;
    if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return;

    const sendToStrip = (channel, data) => {
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send(channel, data);
      }
    };
    const _alive = () => { if (!_activeStreamAborted && _streamGen === _myGen) sendToStrip('strip-stream-alive', {}); };

    const _docs = Array.isArray(attachFiles)
      ? attachFiles.filter(f => f && f.content)
      : (attachFile && attachFile.type !== 'image' ? [attachFile] : []);
    const fileCtxForStream = (attachFile && attachFile.type === 'image' ? attachFile : null) || state.pendingFileContext;
    state.pendingFileContext = null;
    if (_docs.length || fileCtxForStream) sendToStrip("strip-clear-file");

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
      usePendingCapture: true,
      bareCapture: state.screenContextEnabled !== false,
      attachedImage: (Array.isArray(attachImages) && attachImages.length > 0)
        || !!(fileCtxForStream && fileCtxForStream.type === 'image')
        || !!(state.lastAttachedImages && (Date.now() - state.lastAttachedImages.ts) < 30000),
      attachedDocument: _docs.length > 0 || !!(fileCtxForStream && fileCtxForStream.type !== 'image'),
    });

    const scDisplay = require('../lib/contextRules').withoutContextMarkers(screenContextDisplay(sc)) || '';

    const autoMatch = await matcherPromise;
    console.log("[QM TextCmd Match] command:", JSON.stringify(command?.slice(0, 60)));
    console.log("[QM TextCmd Match] autoMatch:", autoMatch ? `"${autoMatch.title}"` : null);

    let effectivePrior = priorConversation;
    let matchedConv = null;
    if (autoMatch && priorConversation.length === 0) {
      matchedConv = autoMatch;
      effectivePrior = (autoMatch.messages || []).map(m => ({ role: m.role, content: m.content }));
      state.lastImportedConversationMeta = { id: autoMatch.id, title: autoMatch.title, source: autoMatch.source };
    }

    state.lastConversation = effectivePrior.slice();
    let _fileBreadcrumb = null;
    if (_docs.length > 1) _fileBreadcrumb = `[Files: ${_docs.map(d => d.name).join(', ')}] `;
    else if (_docs.length === 1) _fileBreadcrumb = `[File: ${_docs[0].name}] `;
    else if (fileCtxForStream) _fileBreadcrumb = `[File: ${fileCtxForStream.name}] `;
    const textCmdHistoryContent = _fileBreadcrumb
      ? `${_fileBreadcrumb}${command || ""}`.trim()
      : command;
    const _pendingUserMsg = textCmdHistoryContent;
    const _pendingUserTs = Date.now();

    try {
      let fullResult = "";
      let _turnSources = null;
      let _turnSaved = false;
      let _turnFile = null;
      const _fixedFile = require('../lib/fixedFile');
      const _turnPictures = require('./pictures').tracker();
      const _reply = () => ({ role: "assistant", content: fullResult, ts: Date.now(), ...(_turnSources && _turnSources.length ? { sources: _turnSources } : {}) });
      let intent = "general";
      let shouldPaste = false;
      let _assistantActed = false;
      let _streamInterrupted = false;

      const isFollowUp = effectivePrior.length > 0;
      const contextForAI = matchedConv ? "" : sc;

      const hasActiveSession = Array.isArray(state.sessionMessages) && state.sessionMessages.length > 0;
      if (conversationId && !hasActiveSession && state.currentChatSessionId !== conversationId) {
        state.currentChatSessionId = conversationId;
      }
      if (!state.currentChatSessionId) {
        state.currentChatSessionId = `hist_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        if (!state.sessionStartTime) state.sessionStartTime = new Date().toISOString();
      }

      const _safeContext = require('../lib/contextBudget').trimScreenContext(contextForAI);
      if (_safeContext !== contextForAI) console.log(`[QM] Screen context cut to the budget (${contextForAI.length} chars read)`);
      const textCmdPayload = {
        command,
        sourceChips:         true,
        screenContext:       _safeContext,
        appName:             require('../lib/focusTracker').getFocusedAppName(),
        styleSettings:       store.get('styleSettings') || undefined,
        styleContext:        require('../lib/focusTracker').focusedStyleContext(),
        conversationHistory: isFollowUp ? effectivePrior : [],
        conversationId:      state.currentChatSessionId,
        preferredModel:      preferredModel || 'auto',
        ...require('./assistant').requestFields(),
      };
      const _sanitizeIcon = (i) => (typeof i === 'string' && /^data:image\//.test(i)) ? i : null;
      const _ctxChips = [];
      {
        const _fg = require('../lib/screenRef').currentFgApp(state.recentApps, state.currentFocusedExe);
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
      if (Array.isArray(attachImages) && attachImages.length) {
        textCmdPayload.attachImages = attachImages.map(img => ({ data: img.base64, mimeType: img.mimeType }));
      }
      if (fileCtxForStream && fileCtxForStream.type === "image") {
        const _pinned = Array.isArray(selectedApps) && selectedApps.some(a => a && !a.autoFocus);
        if (!_pinned) textCmdPayload.screenContext = undefined;
        const allImages = fileCtxForStream._allImages || [fileCtxForStream];
        textCmdPayload.attachImages = allImages.map(img => ({ data: img.base64, mimeType: img.mimeType }));
      }
      if (_docs.length) {
        textCmdPayload.files = _docs.map(d => ({ name: d.name, content: d.content }));
        textCmdPayload.fileText = _docs[0].content;
        textCmdPayload.fileName = _docs[0].name;
      } else if (fileCtxForStream && fileCtxForStream.type !== "image") {
        textCmdPayload.fileText = fileCtxForStream.content;
        textCmdPayload.fileName = fileCtxForStream.name;
      }
      if ((!Array.isArray(textCmdPayload.attachImages) || !textCmdPayload.attachImages.length)
          && state.lastAttachedImages
          && (Date.now() - state.lastAttachedImages.ts) < 30000) {
        textCmdPayload.attachImages = state.lastAttachedImages.images;
        console.log(`[file] recovered ${state.lastAttachedImages.images.length} pasted image(s) from main-side latch (renderer cleared before send)`);
      }
      state.lastAttachedImages = null;
      const _scLen = typeof textCmdPayload.screenContext === 'string' ? textCmdPayload.screenContext.length : 0;
      const _selImgs = [];
      if (includeCurrentScreen && currentScreen?.imageBuffer) {
        _selImgs.push({ data: currentScreen.imageBuffer.toString('base64'), mimeType: currentScreen.mimeType || 'image/jpeg' });
      }
      if (mixedVisualCapture) {
        _selImgs.push({ data: mixedVisualCapture.imageBuffer.toString('base64'), mimeType: mixedVisualCapture.mimeType });
      }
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
      if (_activeStreamAborted) return;

      const _streamT0 = Date.now();
      const stream = streamAICommand(textCmdPayload, undefined, { onAlive: _alive });
      let _firstEventLogged = false;

      for await (const event of stream) {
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
          if (_activeStreamReq) { try { _activeStreamReq.destroy(); } catch {} _activeStreamReq = null; }
          break;
        }
        if (event.type === "intent") {
          intent = event.intent;
          shouldPaste = !!event.paste;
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
          if (_activeStreamAborted) break;
          fullResult = _fixedFile.withFixedFile(fullResult, _turnFile);
          const displayResult = fullResult.replace(/\n?ACTION_JSON:\{[\s\S]*?\}\s*$/m, '').trimEnd();
          if (shouldPaste && (_assistantActed || require('./assistant').replyHasAssistantAction(fullResult))) shouldPaste = false;
          const _imgThumb = (Array.isArray(attachImages) && attachImages[0] && attachImages[0].data)
            ? _imageThumbFromBase64(attachImages[0].data)
            : _imageThumbDataUrl(fileCtxForStream);
          const _fileMeta = _docs.length
            ? { name: _docs.length > 1 ? `${_docs.length} files` : _docs[0].name, type: (_docs.length === 1 && _docs[0].type) ? _docs[0].type : 'file' }
            : (fileCtxForStream && fileCtxForStream.type !== 'image' && fileCtxForStream.name)
              ? { name: fileCtxForStream.name, type: fileCtxForStream.type || 'file' }
              : null;
          if (_pendingUserMsg) state.lastConversation.push({ role: "user", content: _pendingUserMsg, ts: _pendingUserTs || Date.now(), ...(_imgThumb ? { image: _imgThumb } : {}) });
          state.lastConversation.push(_reply());
          state.lastScreenContext = scDisplay;
          if (!state.sessionStartTime) state.sessionStartTime = new Date().toISOString();
          if (textCmdHistoryContent) {
            state.sessionMessages.push({ role: 'user', ts: Date.now(), content: textCmdHistoryContent, ...(_imgThumb ? { image: _imgThumb } : {}), ...(_fileMeta ? { attachedFile: _fileMeta } : {}), ...(_ctxChips.length ? { ctxChips: _ctxChips } : {}) });
            state.sessionMessages.push(_reply());
          }
          _turnPictures.attach(fullResult, state.sessionMessages, state.lastConversation);
          _turnSaved = true;
          saveToChatHistory(scDisplay);
          try {
            const _wc = (command || '').trim().split(/\s+/).filter(Boolean).length;
            state.sendToWindow(state.mainWindow, 'command-recorded', {
              intent: intent || 'general',
              command: command || '',
              wordCount: _wc,
              app: (state.lastFocusedApp && state.lastFocusedApp.app) || '',
            });
          } catch {}
          if (matchedConv && command && fullResult) {
            conversationMatcher.appendExchange(matchedConv.id, command, fullResult);
          }
          sendToStrip("strip-stream-done", {
            result: displayResult,
            intent,
            paste: shouldPaste,
            conversationHistory: state.lastConversation,
            cut: !!event.cut,
            continuable: event.continuable !== false,
          });
        } else if (event.type === "conversation_saved") {
          try { state.noteServerConversationSaved?.(event.conversationId, event.title, { localId: state.currentChatSessionId }); } catch {}
          if (event.conversationId && state.currentChatSessionId !== event.conversationId) state.currentChatSessionId = event.conversationId;
          state.lastActiveConversationId = event.conversationId;
          sendToStrip("strip-conversation-saved", { conversationId: event.conversationId });
        } else if (event.type === "memories_used") {
          sendToStrip("strip-memories-used", { count: event.count });
        } else if (event.type === "action") {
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
          sendToStrip("strip-premium-exhausted", { model: event.model, resetsAt: event.resetsAt, canBuy: !!event.canBuy });
        } else if (event.type === "file_ready") {
          console.log(`[file] file_ready received → forwarding to strip: ${event.file?.filename} (${event.file?.size} bytes)`);
          _turnFile = event.file;
          fullResult = _fixedFile.withFixedFile(fullResult, _turnFile);
          if (_turnSaved && _fixedFile.keepInSaved(_turnFile, state.sessionMessages, state.lastConversation)) saveToChatHistory(scDisplay);
          sendToStrip("strip-file-ready", event.file);
        } else if (event.type === "reminder_created") {
          sendToStrip("strip-reminder-action", { action: event.type, reminder: event.reminder });
          state.sendToWindow(state.mainWindow, 'overlay-chat:reminder-action', { action: event.type, reminder: event.reminder });
        } else if (event.type === "task_created" || event.type === "task_updated" || event.type === "task_stopped" || event.type === "task_failed") {
          sendToStrip("strip-task-action", { action: event.type, task: event.task || null, code: event.code || null, message: event.message || null });
          if (event.type !== "task_failed") {
            state.sendToWindow(state.mainWindow, 'tasks:changed', {});
            try { require('./tasks').poke(); } catch {}
          }
        } else if (event.type === "note_created" || event.type === "note_updated" || event.type === "note_deleted") {
          sendToStrip("strip-note-action", { action: event.type, note: event.note });
          state.sendToWindow(state.mainWindow, 'overlay-chat:note-action', { action: event.type, note: event.note });
          require('./notes').broadcastNoteAction(event);
        } else if (event.type === "dictionary_added") {
          try { if (state.applyDictionaryServerAdd) state.applyDictionaryServerAdd(event.entry); } catch {}
        } else if (event.type === "rule_suggested" || event.type === "rule_created" || event.type === "rule_updated" || event.type === "rule_deleted") {
          sendToStrip("strip-rule-action", { action: event.type, rule: event.rule });
          state.sendToWindow(state.mainWindow, 'overlay-chat:rule-action', { action: event.type, rule: event.rule });
        } else if (event.type === "status") {
          if (!event.step) sendToStrip("strip-status", { phase: event.phase, label: event.label });
        } else if (event.type === "step") {
          sendToStrip("strip-step", event.step);
        } else if (event.type === "search_start") {
          sendToStrip("strip-search-start", { query: event.query });
        } else if (event.type === "sources") {
          try {
            const _s = Array.isArray(event.sources) ? event.sources : [];
            console.log(`[sources] n=${_s.length}`
              + `${_s.length ? ' shape=' + (Number.isFinite(_s[0].n) ? 'normalized' : 'legacy(no n)') : ''}`
              + `${_s.length ? ' spans=' + _s.filter(x => x && x.span).length : ''}`
              + `${_s.length ? ' → ' + _s.slice(0, 4).map(x => (x && (x.domain || x.url)) || '?').join(', ') : ''}`);
          } catch { }
          sendToStrip("strip-sources", { sources: event.sources });
          _turnSources = event.sources;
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
            } catch { }
          }
        } else if (event.type === "picture") {
          if (_turnPictures.add(event.picture)) {
            sendToStrip("strip-picture", { picture: event.picture });
            if (_turnSaved) {
              _turnPictures.attach(fullResult, state.sessionMessages, state.lastConversation);
              try { saveToChatHistory(scDisplay); } catch { }
            }
          }
        } else if (event.type === "images") {
          sendToStrip("strip-search-images", { images: event.images });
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
          _streamInterrupted = true;
          break;
        } else if (event.type === "error") {
          sendToStrip("strip-stream-error", {
            message: event.error || event.message || "Something went wrong",
            code: event.code || null,
          });
          try { require('./pill').notifyPlanLimit(event.code); } catch {}
          break;
        }
      }

      if (_streamInterrupted && !_activeStreamAborted && _streamGen === _myGen) {
        const _sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const MAX_TRIES = 8;
        const RETRY_GAP_MS = 2500;
        let _resumed = false;
        const _stale = () => _activeStreamAborted || _streamGen !== _myGen;
        sendToStrip("strip-stream-reconnecting", {});

        for (let _try = 1; _try <= MAX_TRIES && !_resumed && !_stale(); _try++) {
          await _sleep(RETRY_GAP_MS);
          if (_stale()) break;
          const _online = await checkHealth().catch(() => false);
          if (!_online) continue;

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
                sendToStrip("strip-stream-chunk", { chunk: ev.content });
              } else if (ev.type === 'interrupted') {
                _streamInterrupted = true;
                break;
              } else if (ev.type === 'conversation_saved') {
                try { state.noteServerConversationSaved?.(ev.conversationId, ev.title, { localId: state.currentChatSessionId }); } catch {}
                if (ev.conversationId && state.currentChatSessionId !== ev.conversationId) state.currentChatSessionId = ev.conversationId;
                state.lastActiveConversationId = ev.conversationId;
                sendToStrip("strip-conversation-saved", { conversationId: ev.conversationId });
              } else if (ev.type === 'done') {
                fullResult = _fixedFile.withFixedFile(fullResult, _turnFile);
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
                _turnPictures.attach(fullResult, state.sessionMessages, state.lastConversation);
                _turnSaved = true;
                saveToChatHistory(scDisplay);
                if (matchedConv && command && fullResult) conversationMatcher.appendExchange(matchedConv.id, command, fullResult);
                sendToStrip("strip-stream-done", { result: displayResult, intent, paste: false, conversationHistory: state.lastConversation });
                _resumed = true;
                break;
              }
            }
          } catch {
            _streamInterrupted = true;
          }
          if (!_resumed && !_stale()) sendToStrip("strip-stream-reconnecting", {});
        }

        if (!_resumed && !_stale()) {
          fullResult = _fixedFile.withFixedFile(fullResult, _turnFile);
          const displayResult = fullResult.replace(/\n?ACTION_JSON:\{[\s\S]*?\}\s*$/m, '').trimEnd();
          if (_pendingUserMsg) state.lastConversation.push({ role: "user", content: _pendingUserMsg, ts: _pendingUserTs || Date.now() });
          state.lastConversation.push(_reply());
          _turnPictures.attach(fullResult, state.sessionMessages, state.lastConversation);
          _turnSaved = true;
          saveToChatHistory(scDisplay);
          sendToStrip("strip-stream-done", { result: displayResult, intent, paste: false, conversationHistory: state.lastConversation, interrupted: true });
        }
      }
    } catch (err) {
      if (_activeStreamAborted) return;
      sendToStrip("strip-stream-error", { message: err.message || "Something went wrong" });
    }
  });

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
        if (!require('./assistant').isAssistantAction(event.action)) sendToStrip('strip-action-pending', { action: event.action });
        return true;
      case 'premium_exhausted':
        sendToStrip('strip-premium-exhausted', { model: event.model, resetsAt: event.resetsAt, canBuy: !!event.canBuy });
        return true;
      default:
        return false;
    }
  }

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
    let _restFile = null;
    let done = false;
    let failed = null;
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
          const whole = require('../lib/fixedFile').withFixedFile(prior + rest, _restFile);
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
          if (ev.type === 'file_ready') _restFile = ev.file;
          _forwardAnswerWork(ev, sendToStrip);
        }
      }
    } catch (e) {
      failed = { message: (e && e.message) || 'Something went wrong' };
    }
    if (done) return;
    if (_activeStreamAborted) {
      if (rest) { _replaceAnswer(prior, prior + rest); saveToChatHistory(state.lastScreenContext); }
      return;
    }
    if (_streamGen !== _myGen) return;
    sendToStrip('strip-stream-error', failed || { message: "That didn't finish. Try again." });
  });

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
      collapseStrip(store, { tidy: true });
    }
    saveToChatHistory(state.lastScreenContext);
    state.lastScreenCapture = null;
    state.pendingFileContext = null;
  });


  ipcMain.handle("strip:get-view-mode", () => state.pillViewMode || 'collapsed');
  ipcMain.handle("strip:get-glass", () => {
    setImmediate(() => {
      try {
        const backdrop = require('../lib/backdrop');
        require('../lib/windowManager').applyGlassTint(backdrop.GLASS_TINT.a);
      } catch {}
    });
    return !!state.stripGlass;
  });

  ipcMain.on("strip:set-height", () => {
    return;
  });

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

  ipcMain.on("strip:set-ignore-mouse", (_, { ignore, forward }) => {
    if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return;
    state.miniStripWindow.setIgnoreMouseEvents(ignore, { forward: !!forward });
  });

  const _probedApps = new Map();

  ipcMain.on('strip:report-selected-apps', (_, apps) => {
    state.selectedAppSpecs = Array.isArray(apps) ? apps.filter(a => a && !a.autoFocus) : [];
    state.screenContextChipOn = Array.isArray(apps) && apps.some(a => a && a.autoFocus);

    for (const app of state.selectedAppSpecs) {
      const key = app.hwnd || app.appName;
      if (!key || _probedApps.has(key)) continue;

      _probedApps.set(key, 'pending');

      const dn = app.displayName || app.name || app.appName || app.hwnd;
      _probedApps.set(key, 'text');
      console.log(`[probe] ${dn}: text (skipped probe)`);
    }
  });

  state.getAppExtractMode = (key) => _probedApps.get(key) || null;

  ipcMain.on("minimize-strip", () => {
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      collapseStrip(store);
    }
  });



  ipcMain.handle('app-context:get-all-apps', () => (require('../lib/companyPolicy').isOn('runningApps') ? (state.allRunningApps || []).map(a => ({ ...a })) : []));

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


  ipcMain.handle('app-context:get-recent-apps', () => {
    return (state.recentApps || []).map(a => ({ ...a }));
  });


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
            const id = MAC_BROWSERS.has(a.appName)
              ? macBrowserId(a.appName)
              : macRegularId(a.exePath);

            const iconPath = (() => {
              const exePath = a.exePath || '';
              const bundleMatch = exePath.match(/^(.+?\.app)(\/|$)/);
              if (bundleMatch) {
                const p = bundleMatch[1];
                try { if (fs.existsSync(p)) return p; } catch {}
              }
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
              return null;
            })();
            const iconDataUrl = (iconPath && state._appIconCache[iconPath]) || null;
            return { id, hwnd: null, exePath: a.exePath, iconPath, name: a.appName, displayName: a.title || a.appName, title: a.title, appName: a.appName, iconDataUrl };
        });
        _fillOpenAppIcons(appsWithIcons);
        return resolve(appsWithIcons);
      } catch (e) {
        return resolve([]);
      }
    }
    if (process.platform !== 'win32') return resolve([]);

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

        const titleParts = w.title.split(/\s[-–—|\\]\s/);
        if (titleParts.length >= 2) {
          const lastPart = titleParts[titleParts.length - 1].trim();
          if (lastPart.length >= 2 && lastPart.length <= 30) {
            w.name = lastPart;
          }
        }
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
        const uwpApps = rawApps.filter(a => a.exePath.toLowerCase().includes('\\windowsapps\\'));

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
            const exeBase = (a.exePath || '').split(/[\\/]/).pop() || '';
            const procName = exeBase.replace(/\.exe$/i, '') || a.name;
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
              const winIcon = uwpIconMap[a.name] || null;
              try {
                const r = await getIconForProcess(procName);
                if (r && r.iconDataUrl) { iconDataUrl = r.iconDataUrl; dbgSrc = 'helper'; }
              } catch {}
              if (!iconDataUrl && !isWinApps) {
                try {
                  const img = await app.getFileIcon(a.exePath, { size: 'large' });
                  if (img && !img.isEmpty()) { iconDataUrl = img.toDataURL(); dbgSrc = 'getFileIcon'; }
                } catch {}
              }
              if (!iconDataUrl && winIcon) { iconDataUrl = winIcon; dbgSrc = 'WM_GETICON'; }
              if (iconDataUrl && !(_isOffice && dbgSrc === 'getFileIcon')) state._appIconCache[a.exePath] = iconDataUrl;
            }
            console.log(`[get-open-apps] icon name="${a.name}" proc="${procName}" winApps=${isWinApps} src=${dbgSrc || 'none'} exe="${a.exePath}"`);
            return { ...a, id: a.exePath, displayName: a.title || a.name, iconDataUrl };
          })
        );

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

  let _openAppsRefreshing = null;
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
    if (!require('../lib/companyPolicy').isOn('runningApps')) return [];
    const cached = state._openAppsCache;
    if (cached && Date.now() - cached.ts < 15000) return cached.data;
    if (cached && cached.data.length) {
      _refreshOpenAppsCache();
      return cached.data;
    }
    return _refreshOpenAppsCache();
  });

  setTimeout(() => { if (require('../lib/companyPolicy').isOn('runningApps')) _refreshOpenAppsCache(); }, 4000);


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

  async function _resolveUrlsFromHistory(titles) {
    const urlMap = new Map();
    if (!titles.length) return urlMap;

    const sqlite3 = await _findSqlite3();
    if (!sqlite3) return urlMap;

    const historyPaths = [];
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
    if (process.platform === 'darwin') {
      const safariHistPath = path.join(os.homedir(), 'Library', 'Safari', 'History.db');
      try { if (fs.existsSync(safariHistPath)) historyPaths.push({ path: safariHistPath, type: 'safari' }); } catch {}
    }

    for (const histEntry of historyPaths) {
      const tmp = path.join(os.tmpdir(), `qm_hist_${Date.now()}.db`);
      try {
        fs.copyFileSync(histEntry.path, tmp);
        const escaped = titles.map(t => `'${t.replace(/'/g, "''")}'`).join(',');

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
          if (urlMap.has(title)) continue;
          const isRedirect = url.includes('google.com/url?') || url.includes('links.email.');
          if (!isRedirect) urlMap.set(title, url);
        }
        for (const row of rows) {
          const { title, url } = row;
          if (title && url && !urlMap.has(title)) urlMap.set(title, url);
        }

        const unresolved = titles.filter(t => !urlMap.has(t));
        if (unresolved.length) {
          const likeClauses = unresolved.map(t => {
            const normalized = t.slice(0, 40)
              .replace(/'/g, "''")
              .replace(/%/g, '\\%')
              .replace(/_/g, '\\_')
              .replace(/[^\x20-\x7E]+/g, '%');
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
            const match = unresolved.find(t => {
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
          const escaped = urls.map(u => `'${u.replace(/'/g, "''")}'`).join(',');
          const rows = await _sqliteQueryJson(sqlite3, tmp,
            `SELECT im.page_url, hex(fb.image_data) as hex_data FROM icon_mapping im JOIN favicon_bitmaps fb ON fb.icon_id=im.icon_id WHERE im.page_url IN (${escaped}) AND fb.image_data IS NOT NULL ORDER BY (CASE WHEN fb.width=0 THEN 100000 ELSE fb.width END) DESC`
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
      if (faviconMap.size >= urlMap.size) break;
    }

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

  async function _fetchBrowserTabsWin(hwnd) {
    const safeHwnd = parseInt(hwnd, 10);
    if (!safeHwnd || isNaN(safeHwnd)) return [];

    const cacheKey = `tabs_${safeHwnd}`;
    const cached = state._tabCache?.[cacheKey];
    if (cached && Date.now() - cached.ts < 180000 && cached.data.some(t => t.favicon)) return cached.data;
    if (!state._tabCache) state._tabCache = {};

    const _parseTitles = (out) => (out && out.trim()) ? out.trim().split('\n').map(t => t.trim()).filter(Boolean) : [];
    let titles;
    const helperTabs = await require('../lib/uiaHelper').run('tabs', [String(safeHwnd)], { timeout: 8000, trim: false });
    if (helperTabs !== null) {
      titles = _parseTitles(helperTabs);
    } else {
      titles = [];
    }

    if (!titles.length) {
      try {
        const { getWindowTitle } = require('../lib/winEnum');
        const winTitle = getWindowTitle(safeHwnd);
        if (winTitle) {
          const activeTab = winTitle
            .replace(/\s*[-\u2013\u2014]\s*(Google Chrome|Microsoft Edge|Firefox|Brave Browser|Opera|Vivaldi|Arc)\s*$/i, '')
            .trim();
          if (activeTab && activeTab !== winTitle) {
            const clean = activeTab.replace(/\s*[-\u2013\u2014]\s*Memory usage\s*[-\u2013\u2014]\s*\d+\s*MB\s*$/i, '');
            return [{ title: clean, url: null, favicon: null, windowIndex: 1, tabIndex: 1 }];
          }
        }
      } catch {}
      return [];
    }

    const cleanTitles = titles.map(t => t.replace(/\s*[-–—]\s*(?:High\s+)?memory usage\s*[-–—]\s*[\d.,]+\s*[KMGT]?B\b/gi, '').trim());
    const allTitles = [...new Set([...cleanTitles, ...titles])];
    const urlMap = await _resolveUrlsFromHistory(allTitles);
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
          if (buf.length < 100) continue;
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
    const GENERIC_TITLE_WORDS = new Set([
      'sign', 'signin', 'login', 'logon', 'account', 'accounts', 'auth', 'oauth',
      'home', 'dashboard', 'welcome', 'inbox', 'mail', 'email', 'app', 'apps',
      'portal', 'settings', 'profile', 'search', 'index', 'page', 'online',
      'new', 'tab', 'untitled', 'loading', 'redirecting', 'continue', 'verify',
    ]);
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
          const host = hostFromTitle(title);
          if (host) {
            const icon = await fetchFaviconByDomain(host);
            if (icon) { result[idx].favicon = icon; result[idx]._favSrc = 'host-in-title'; return; }
          }
          const hinted = domainFromTitle(title);
          if (hinted) {
            const icon = await fetchFaviconByDomain(hinted);
            if (icon) { result[idx].favicon = icon; result[idx]._favSrc = 'hint'; return; }
          }
          const parts = title.split(/[^a-zA-Z0-9]+/).filter(p => p.length >= 3).reverse();
          for (const part of parts) {
            const clean = part.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (clean.length < 3 || clean.length > 20) continue;
            if (GENERIC_TITLE_WORDS.has(clean)) continue;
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

  ipcMain.handle('app-context:get-favicon', async (_, pageUrl) => {
    try {
      const u = new URL(String(pageUrl || ''));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return (await require('../lib/focusTracker').fetchFavicon(u.href)) || null;
    } catch { return null; }
  });

  ipcMain.handle('app-context:browser-tabs-access', (_, appName) => {
    if (process.platform !== 'darwin') return 'ok';
    try { return require('../lib/macCapture').browserTabsAccess(String(appName || '')); } catch { return 'error'; }
  });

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

  _fetchBrowserTabsWinFn = _fetchBrowserTabsWin;

  ipcMain.on("replace-selection", (_, { text, fromAnswer } = {}) => {
    if (typeof text !== "string" || !text.trim()) return;

    const _stripWin = state.miniStripWindow;
    if (_stripWin && !_stripWin.isDestroyed() && _stripWin.isFocused()) {
      const _behind = fromAnswer ? state.lastFocusedApp : null;
      if (!_behind || !(_behind.app || _behind.hwnd)) {
        console.log('[paste] skipped — mini strip has focus (typed command; nothing external to paste into)');
        try { state.sendToWindow(_stripWin, 'strip-paste-result', { pasted: false }); } catch {}
        return;
      }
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

    const _origin = (state.cmdOriginTarget && Date.now() - state.cmdOriginTarget.ts < 5 * 60 * 1000)
      ? state.cmdOriginTarget : null;

    state.cmdOriginTarget = null;

    const appName = (_origin && _origin.app) || (() => {
      try {
        const pill = require('./pill');
        const name = pill.getFocusedAppName();
        if (name) return name;
      } catch {}
      const apps = (state.recentApps || []).filter(a => !OWN_APP_RE.test(a.displayName || ''));
      return apps[0]?.displayName || '';
    })();
    const _program = _pasteProgram(_origin, appName);
    const { text: convertedText, html, mode } = convertForApp(text, appName, { program: _program });
    console.log(`[paste] markdown convert: mode=${mode} app="${appName}" program="${_program}" html=${!!html}`);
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

    const stripSettings = store.get("stripSettings", {});
    const alwaysShow  = stripSettings.alwaysShow  ?? store.get("stripAlwaysShow",  false);
    const autoDismiss = stripSettings.autoDismiss  ?? store.get("stripAutoDismiss", true);

    const win = state.miniStripWindow;
    if (win && !win.isDestroyed()) {
      win.setAlwaysOnTop(false);
    }

    const _restoreAfterPaste = () => {
      console.log(`[clipboard] strip:replace-selection — restoring saved clipboard`);
      clipboard.writeText(savedClipboard);
      state.clipboardBusy = false;
      if (win && !win.isDestroyed()) {
        if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
        win.setAlwaysOnTop(true, 'screen-saver', 1);
        if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      }
    };

    const _failPaste = (reason, label) => {
      state.clipboardBusy = false;
      if (win && !win.isDestroyed()) {
        if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
        win.setAlwaysOnTop(true, 'screen-saver', 1);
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
          if (_origin && _origin.hwnd) {
            try {
              require('../lib/winFocus').focusWindow(_origin.hwnd, _origin.focusedControl);
              await new Promise(r => setTimeout(r, 180));
            } catch (e) { console.warn('[paste] origin refocus failed:', e.message); }
          }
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

const _POLL_BROWSERS = new Set(['chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi', 'arc']);

async function _runBrowserTabPoll(primeAll = false) {
  if (state._browserTabsBusy) return;
  if (!_fetchBrowserTabsWinFn) return;
  if (!require('../lib/companyPolicy').isOn('runningApps')) return;

  let browserWindows;
  try {
    const { getVisibleWindows } = require('../lib/winEnum');
    browserWindows = getVisibleWindows().filter(w => _POLL_BROWSERS.has(w.name.toLowerCase()) && w.width > 0 && w.height > 0);
  } catch { return; }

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

  state._pokeBrowserTabPoll = (hwnd) => {
    if (!require('../lib/companyPolicy').isOn('runningApps')) return;
    const key = `tabs_${parseInt(hwnd, 10)}`;
    const cached = state._tabCache?.[key];
    if (cached && Date.now() - cached.ts < 90000) return;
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

  await new Promise(r => setTimeout(r, 10000));
  await _runBrowserTabPoll(true);
  const { idleAwareInterval } = require('../lib/idleGate');
  idleAwareInterval('tabPoller', () => _runBrowserTabPoll(), 90000);
}

module.exports = { register, startWin32BrowserTabsPoller };
