'use strict';

const { ipcMain, nativeImage } = require('electron');
const state = require('../lib/appState');
const stripChat = require('../lib/stripChat');
const { persistActiveConversation } = require('../lib/focusTracker');

function _imageThumbDataUrl(fileCtx) {
  try {
    if (!fileCtx || fileCtx.type !== 'image' || !fileCtx.base64) return null;
    let ni = nativeImage.createFromBuffer(Buffer.from(fileCtx.base64, 'base64'));
    if (ni.isEmpty()) return null;
    if (ni.getSize().width > 360) ni = ni.resize({ width: 360, quality: 'good' });
    return `data:image/jpeg;base64,${ni.toJPEG(70).toString('base64')}`;
  } catch { return null; }
}

function register(deps) {
  const {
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
  } = deps;

  function _cleanMsgContent(content) {
    return String(content || '')
      .replace(/\[File:[^\]]+\]/gi, '')
      .replace(/\[FILE\][\s\S]*?\[\/FILE\]/g, '')
      .replace(/\[REMINDER\][\s\S]*?\[\/REMINDER\]/g, '')
      .replace(/\[TASK(_STOP|_UPDATE)?\][\s\S]*?\[\/TASK\1\]/g, '')
      .replace(/ACTION_JSON:\{[\s\S]*?\}/g, '')
      .replace(/```[\s\S]*?```/g, '[code]')
      .replace(/^[\s\S]{0,200}?(?=\n\n|\n[A-Z]|[A-Za-z]{4,})/m, (m) => {
        return /^\{|^\[|^Screen Context|^Running apps/i.test(m.trim()) ? '' : m;
      })
      .replace(/\\n/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300);
  }

  async function _generateSummary(messages) {
    try {
      const turns = messages
        .filter(m => m.role === 'user' || m.role === 'assistant')
        .map(m => ({ role: m.role, content: _cleanMsgContent(m.content) }))
        .filter(m => m.content.length > 0);
      if (turns.length === 0) return null;
      const summary = await chatViaAPI(
        'You are a conversation title generator. Given a conversation, reply with ONLY a very short plain-text title of 2-4 words naming the user\'s main topic or request (aim for 3 words; never more than 4). IGNORE any meta-remarks about the assistant\'s abilities. No markdown, no quotes, no punctuation at start/end, no explanation. Plain words only.',
        turns
      );
      const clean = (summary || '').trim()
        .replace(/\*+/g, '')
        .replace(/^#+\s*/, '')
        .replace(/^[-–—\s]+|[-–—\s]+$/g, '')
        .replace(/[_`]/g, '')
        .replace(/^["']|["']$/g, '')
        .replace(/^\.|\.$/g, '')
        .trim();
      return clean.slice(0, 70) || null;
    } catch {
      return null;
    }
  }

  const CLOUD_SAVE_DELAY_MS = 4000;
  const _serverSaved  = new Set();
  const _pendingCloud = new Map();

  function _broadcastHistory() {
    state.sendToWindow(state.mainWindow, "chat-history-updated");
    state.sendToWindow(state.miniStripWindow, "chat-history-updated");
  }

  function _cloudSaveNow(id) {
    _pendingCloud.delete(id);
    if (_serverSaved.has(id)) return;
    const userId = store.get("dbUserId");
    if (!userId) return;
    const history = store.get("chatHistory", []);
    const entry = history.find(h => h.id === id);
    if (!entry) return;
    saveConversation(userId, entry).catch(e => console.error('[SYNC] Save error:', e.message));
    _generateSummary((entry.messages || []).slice()).then(summary => {
      if (!summary || _serverSaved.has(id)) return;
      const h2 = store.get("chatHistory", []);
      const i2 = h2.findIndex(h => h.id === id);
      if (i2 === -1) return;
      h2[i2].title = summary;
      store.set("chatHistory", h2);
      saveConversation(userId, h2[i2]).catch(() => {});
      _broadcastHistory();
    });
  }

  function _scheduleCloudSave(id) {
    if (_serverSaved.has(id)) return;
    if (_pendingCloud.has(id)) clearTimeout(_pendingCloud.get(id));
    _pendingCloud.set(id, setTimeout(() => _cloudSaveNow(id), CLOUD_SAVE_DELAY_MS));
  }

  state.noteServerConversationSaved = function noteServerConversationSaved(serverId, title, { localId = null } = {}) {
    if (!serverId) return;
    _serverSaved.add(serverId);
    if (_pendingCloud.has(serverId)) { clearTimeout(_pendingCloud.get(serverId)); _pendingCloud.delete(serverId); }
    const history = store.get("chatHistory", []);
    let changed = false;
    if (localId && localId !== serverId) {
      if (_pendingCloud.has(localId)) { clearTimeout(_pendingCloud.get(localId)); _pendingCloud.delete(localId); }
      const i = history.findIndex(h => h.id === localId);
      if (i !== -1 && !history.some(h => h.id === serverId)) { history[i].id = serverId; changed = true; }
      else if (i !== -1) { history.splice(i, 1); changed = true; }
    }
    const t = typeof title === 'string' ? title.trim() : '';
    if (t) {
      const j = history.findIndex(h => h.id === serverId);
      if (j !== -1 && history[j].title !== t) { history[j].title = t; changed = true; }
    }
    if (changed) { store.set("chatHistory", history); _broadcastHistory(); }
  };

  function saveToChatHistory(sourceTextOrMsgs, _ignored, _store, _deps) {
    const explicitMsgs = Array.isArray(sourceTextOrMsgs) ? sourceTextOrMsgs : null;
    const msgs = explicitMsgs || state.sessionMessages;
    const sourceText = explicitMsgs ? '' : (sourceTextOrMsgs || '');

    if (!Array.isArray(msgs) || msgs.length === 0) return;
    const hasUser      = msgs.some(m => m.role === 'user');
    const hasAssistant = msgs.some(m => m.role === 'assistant');
    if (!hasUser || !hasAssistant) return;

    const rawFirst     = (msgs.find(m => m.role === 'user')?.content || '').trim();
    const firstUserMsg = _cleanMsgContent(rawFirst);
    const placeholder  = firstUserMsg.length > 70 ? firstUserMsg.slice(0, 70) + '…' : firstUserMsg || 'Untitled';
    const lastAssistantMsg = [...msgs].reverse().find(m => m.role === 'assistant')?.content || '';
    const now = new Date().toISOString();

    let sessionId = _deps && _deps.sessionId;
    if (!sessionId) {
      if (!state.currentChatSessionId) {
        state.currentChatSessionId = `hist_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      }
      sessionId = state.currentChatSessionId;
    }

    const history = store.get("chatHistory", []);
    const idx = history.findIndex(h => h.id === sessionId);
    if (idx !== -1) {
      const cur = history[idx];
      cur.lastResult       = lastAssistantMsg;
      cur.messageCount     = Math.floor(msgs.length / 2);
      cur.messages         = msgs.slice();
      if (!cur.title || cur.title === cur._placeholder) { cur.title = placeholder; cur._placeholder = placeholder; }
      cur.sessionEnd       = now;
      cur.lastInteractedAt = now;
      store.set("chatHistory", history);
    } else {
      const entry = {
        id:               sessionId,
        timestamp:        (explicitMsgs ? null : state.sessionStartTime) || now,
        sessionStart:     (explicitMsgs ? null : state.sessionStartTime) || now,
        sessionEnd:       now,
        lastInteractedAt: now,
        title:            placeholder,
        _placeholder:     placeholder,
        sourceText:       sourceText.slice(0, 300),
        messageCount:     Math.floor(msgs.length / 2),
        lastResult:       lastAssistantMsg,
        messages:         msgs.slice(),
      };
      store.set("chatHistory", [entry, ...history].slice(0, 200));
    }
    _broadcastHistory();
    _scheduleCloudSave(sessionId);
  }

  state.startNewStripChat = (reason) => {
    if (!stripChat.startsNewChat({ prior: [], sessionMessages: state.sessionMessages })) return false;
    try { saveToChatHistory(state.lastScreenContext); } catch (e) { console.warn('[strip] saving the old chat failed:', e.message); }
    stripChat.beginNewChat(state);
    state.sendToWindow(state.miniStripWindow, 'strip-new-chat');
    console.log(`[strip] new chat: ${reason || 'a fresh request'}`);
    return true;
  };


  ipcMain.handle("get-chat-history", () => {
    const history = store.get("chatHistory", []);
    return history.map(({ id, timestamp, lastInteractedAt, title, sourceText, messageCount, lastResult, messages }) => ({
      id, timestamp, lastInteractedAt, title, sourceText, messageCount, lastResult: lastResult || '', messages: messages || [],
    }));
  });

  ipcMain.handle("get-history-messages", (_, { id }) => {
    const history = store.get("chatHistory", []);
    const entry = history.find(h => h.id === id);
    return entry ? entry.messages : null;
  });

  ipcMain.handle("delete-history-entry", (_, { id }) => {
    const history = store.get("chatHistory", []);
    store.set("chatHistory", history.filter(h => h.id !== id));
    const userId = store.get("dbUserId");
    if (userId) deleteConversation(id).catch(e => console.error('[SYNC] Delete error:', e.message));
    return true;
  });

  ipcMain.handle("clear-chat-history", () => {
    store.set("chatHistory", []);
    const userId = store.get("dbUserId");
    if (userId) clearConversations(userId).catch(e => console.error('[SYNC] Clear error:', e.message));
    return true;
  });

  ipcMain.handle("clear-all-data", () => {
    store.set("chatHistory", []);
    store.set("importedConversations", []);
    store.set("deletedConversationIds", []);
    store.delete("activeConversationId");
    state.clearConversationState();

    const userId = store.get("dbUserId");
    if (userId) clearConversations(userId).catch(e => console.error('[SYNC] Clear error:', e.message));

    const emptyList = [];
    state.sendToWindow(state.mainWindow, "imported-conversations-updated", emptyList);
    state.sendToWindow(state.mainWindow, "chat-history-updated");
    state.sendToWindow(state.miniStripWindow, "imported-conversations-updated", emptyList);
    state.sendToWindow(state.miniStripWindow, "chat-history-updated");
    state.sendToWindow(state.miniStripWindow, "strip-new-chat");
    return true;
  });

  const _notesUpdatedFromAction = (event) => { try { require('./notes').broadcastNoteAction(event); } catch {} };

  ipcMain.handle("wipe-all-data", async () => {
    console.log('[WIPE] Wiping ALL user data...');

    try { const vp = require('../lib/companyFeatures').meetingsIpc().voiceProfiles(); if (vp) vp.removeAll(); } catch (e) { console.warn('[WIPE] voice profiles:', e.message); }
    try { require('../lib/meetingDiagnostics').wipeDiagnostics(require('electron').app.getPath('userData')); } catch (e) { console.warn('[WIPE] meeting diagnostics:', e.message); }

    const keysToKeep = [
      'authToken', 'authIdToken', 'authRefreshToken', 'authUser', 'dbUserId',
      'onboardingComplete', 'userName', 'serverUrl', '_settingsModifiedAt',
      '_loginItemSetOnce', '_macPermissionsShown',
      'shortcut', 'dictationShortcut', 'vadMaxSeconds', 'vadSilenceMs',
      'stripSettings', 'stripAlwaysShow', 'stripAutoDismiss', 'styleSettings',
      'theme', 'opacity', 'alwaysOnTop', 'startMinimized',
      'floatingBtnEnabled', 'magicDotEnabled', 'preferredModel',
      'meetingAlwaysShowDisclosure', 'meetingDisclosureAccepted',
      'companyPolicyCache', 'settingChosenAt', 'runningAppsEnabled',
    ];
    const allKeys = Object.keys(store.store);
    for (const key of allKeys) {
      if (!keysToKeep.includes(key)) store.delete(key);
    }
    store.set('chatHistory', []);
    store.set('importedConversations', []);
    store.set('deletedConversationIds', []);
    store.set('dictionary', []);
    store.set('snippets', []);
    store.set('quickDotPrompts', []);
    store.delete('activeConversationId');

    state.clearConversationState();

    const userId = store.get('authUser')?.sub;
    if (userId) {
      await clearConversations(userId).catch(e => console.error('[WIPE] clearConversations:', e.message));
      await clearMemories().catch(e => console.error('[WIPE] clearMemories:', e.message));
      const ops = [
        clearSnippets().catch(e => console.error('[WIPE] clearSnippets:', e.message)),
        clearDictionary().catch(e => console.error('[WIPE] clearDictionary:', e.message)),
        clearNotes().catch(e => console.error('[WIPE] clearNotes:', e.message)),
        clearMeetings().catch(e => console.error('[WIPE] clearMeetings:', e.message)),
        clearReminders().catch(e => console.error('[WIPE] clearReminders:', e.message)),
        resetQuickDotPromptsAPI().catch(e => console.error('[WIPE] resetQuickDotPrompts:', e.message)),
        mergeUserSettings(userId, { _stats: null, _favs: null, _activeConvId: null }).catch(e => console.error('[WIPE] clearUserSettings:', e.message)),
      ];
      await Promise.allSettled(ops);
    }

    state.sendToWindow(state.mainWindow, 'imported-conversations-updated', []);
    state.sendToWindow(state.mainWindow, 'chat-history-updated');
    state.sendToWindow(state.miniStripWindow, 'imported-conversations-updated', []);
    state.sendToWindow(state.miniStripWindow, 'chat-history-updated');
    state.sendToWindow(state.miniStripWindow, 'strip-new-chat');
    require('./notes').broadcastNotesUpdated({ type: 'wipe' });

    console.log('[WIPE] Done — all user data cleared');
    return true;
  });

  // ── Active Conversation IPC ───────────────────────────────────────────────────

  ipcMain.handle("conversation:get-active", async () => {
    try {
      return await getActiveConversation();
    } catch (e) {
      console.error('[CONV] get-active error:', e.message);
      return { conversationId: null, messages: [] };
    }
  });

  ipcMain.handle("conversation:new", async () => {
    try {
      const conversationId = await startNewConversation();
      state.lastActiveConversationId = conversationId;
      return { conversationId };
    } catch (e) {
      console.error('[CONV] new error:', e.message);
      return { conversationId: null };
    }
  });

  ipcMain.handle("conversation:set-active", async (_, { conversationId }) => {
    try {
      await setActiveConversation(conversationId);
      state.lastActiveConversationId = conversationId;
      return { success: true };
    } catch (e) {
      console.error('[CONV] set-active error:', e.message);
      return { success: false };
    }
  });

  ipcMain.handle("conversation:clear", async () => {
    try {
      await clearActiveConversation();
      state.clearConversationState();
      return { success: true };
    } catch (e) {
      console.error('[CONV] clear error:', e.message);
      return { success: false };
    }
  });


  ipcMain.handle("tickets:submit", async (_, { issueType, description }) => {
    try {
      const ticket = await submitTicket(issueType, description);
      return { success: true, ticket };
    } catch (err) {
      console.error('[TICKETS] Submit error:', err.message);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle("tickets:get", async () => {
    try {
      const tickets = await getTickets();
      return { success: true, tickets };
    } catch (err) {
      console.error('[TICKETS] Fetch error:', err.message);
      return { success: false, error: err.message, tickets: [] };
    }
  });

  ipcMain.handle("subscription:get", async () => {
    try {
      const subscription = await getSubscription();
      return { success: true, subscription };
    } catch (err) {
      console.error('[SUBSCRIPTION] Fetch error:', err.message);
      return { success: false, error: err.message, subscription: null };
    }
  });

  ipcMain.on("save-conversation", (_, { history, sessionId }) => {
    if (Array.isArray(history)) {
      state.lastConversation = history;
      if (history.length === 0) {
        state.lastScreenContext = ""; state.lastScreenCapture = null;
        state.lastHighlightText = null;
        state.lastImportedConversationMeta = null;
        state.currentChatSessionId = null;
        state.sessionMessages = [];
        state.sessionStartTime = null;
      } else if (sessionId) {
        state.currentChatSessionId = sessionId;
        state.sessionMessages = history.slice();
        state.sessionStartTime = null;
      }
    }
  });

  ipcMain.on("continue-imported-conversation", (_, { id, messages, title, source }) => {
    if (!Array.isArray(messages) || !messages.length) return;
    state.lastConversation = messages.map(m => ({
      role: m.role === 'human' ? 'user' : m.role,
      content: String(m.content || ''),
    })).filter(m => m.content.trim());
    state.lastScreenContext = ""; state.lastScreenCapture = null;
    const activeId = id || `live_import_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    state.lastImportedConversationMeta = { id: activeId, title: title || "", source: source || "" };
    persistActiveConversation(store, activeId);
    console.log(`[QuickMind] Loaded imported conversation "${title}" (${source}): ${state.lastConversation.length} messages`);

    state.sendToWindow(state.miniStripWindow, "conversation-loaded", {
      id: activeId,
      title: title || "",
      source: source || "",
      messageCount: Math.floor(state.lastConversation.length / 2),
      conversationHistory: state.lastConversation,
    });
  });

  let _overlayChatHistory = [];
  let _overlayChatAborted = false;
  let _overlayChatConvId = null;
  let _overlayStreamReq = null;

  ipcMain.on('overlay-chat:send', async (_, { text, fileContext, selectedApps, meetingContext, screenCtx }) => {
    const win = state.mainWindow;
    if (!win || win.isDestroyed() || !text?.trim()) return;

    _overlayChatAborted = false;
    _overlayStreamReq = null;
    const command = text.trim();

    const _isFollowUpGate = _overlayChatHistory.length > 1;
    const _curApp = require('../lib/screenRef').currentFgApp(state.recentApps, state.currentFocusedExe);
    const _targetHwnd = process.platform === 'win32'
      ? (_curApp?.hwnd || state.recentApps?.[0]?.hwnd
          || (state.lastFocusedApp?.platform === 'win32' && state.lastFocusedApp.hwnd)
          || null)
      : null;
    const { resolveCommandContext } = require('../lib/commandContext');
    let capturedScreenContext = '';
    let capturedScreenCapture = null;
    {
      const resolved = await resolveCommandContext({
        command,
        selectedApps,
        isFollowUp: _isFollowUpGate,
        targetHwnd: _targetHwnd,
        bareCapture: screenCtx !== false && state.screenContextEnabled !== false,
        surface: 'overlay',
        attachedImage: !!(fileContext && fileContext.type === 'image'),
        attachedDocument: !!(fileContext && fileContext.type !== 'image'),
      });
      capturedScreenContext = typeof resolved.sc === 'string' ? resolved.sc : '';
      const _toImg = (v) => (v && v.imageBuffer) ? { data: v.imageBuffer.toString('base64'), mimeType: v.mimeType || 'image/jpeg' } : null;
      const _imgs = require('../lib/contextRules').screenImagesToSend({
        hasAttachment: !!(fileContext && fileContext.type === 'image'),
        selected: [_toImg(resolved.mixedVisualCapture)].filter(Boolean),
        bare: _toImg(resolved.hotkeyVisualCapture),
      });
      if (_imgs.length > 0) capturedScreenCapture = _imgs[0];
    }

    {
      const _read = capturedScreenContext;
      capturedScreenContext = require('../lib/contextBudget').trimScreenContext(capturedScreenContext);
      if (capturedScreenContext !== _read) console.log(`[overlay-chat] Screen context cut to the budget (${_read.length} chars read)`);
    }

    const _sanitizeIcon = (i) => (typeof i === 'string' && /^data:image\//.test(i)) ? i : null;
    const contextChips = [];
    {
      const _fg = _curApp;
      if (screenCtx !== false && state.screenContextEnabled !== false && _fg) {
        contextChips.push({
          label: 'Screen Context',
          icon: _sanitizeIcon(_fg.iconDataUrl),
          title: (_fg.displayName || _fg.name || '').slice(0, 200),
        });
      }
      if (Array.isArray(selectedApps)) {
        for (const a of selectedApps) {
          const _lbl = a.displayName || a.tabTitle || a.name || a.appName;
          if (_lbl) contextChips.push({ label: String(_lbl).slice(0, 160), icon: _sanitizeIcon(a.iconDataUrl || a.favicon), title: String(_lbl).slice(0, 200) });
          if (contextChips.length >= 4) break;
        }
      }
    }

    const _imgThumb = _imageThumbDataUrl(fileContext);
    const _fileMeta = (fileContext && fileContext.type !== 'image' && fileContext.name)
      ? { name: fileContext.name, type: fileContext.type || 'file' }
      : null;
    _overlayChatHistory.push({
      role: 'user', content: command, ts: Date.now(),
      ...(_imgThumb ? { image: _imgThumb } : {}),
      ...(_fileMeta ? { attachedFile: _fileMeta } : {}),
      ...(contextChips.length ? { ctxChips: contextChips } : {}),
    });

    if (!_overlayChatConvId) _overlayChatConvId = `qm_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const _sendConvId = _overlayChatConvId;

    const payload = {
      command,
      ...(contextChips.length ? { contextChips } : {}),
      appName: require('../lib/focusTracker').getFocusedAppName(),
      styleSettings: store.get('styleSettings') || undefined,
      styleContext: require('../lib/focusTracker').focusedStyleContext(),
      conversationHistory: _overlayChatHistory.length > 2 ? _overlayChatHistory.slice(0, -1) : [],
      conversationId: _sendConvId,
      preferredModel: store.get('preferredModel') || 'auto',
      ...require('./assistant').requestFields(),
    };

    if (fileContext) {
      if (fileContext.type === 'image') {
        const allImages = fileContext._allImages || [fileContext];
        payload.attachImages = allImages.map(img => ({ data: img.base64, mimeType: img.mimeType }));
      } else {
        payload.fileText = fileContext.content;
        payload.fileName = fileContext.name;
      }
    }

    if (meetingContext) {
      payload.meetingTranscript = meetingContext;
    }

    if (capturedScreenContext) payload.screenContext = capturedScreenContext;
    if (capturedScreenCapture && !payload.screenCapture) payload.screenCapture = capturedScreenCapture;

    if (_overlayChatAborted) return;

    let fullResponse = '';
    let doneSent = false;
    let _overlayImages = null;
    let _overlaySources = null;
    try {
      require('./assistant').logRequest(payload);
      const stream = streamAICommand(payload);
      for await (const event of stream) {
        if (event.type === 'stream_req') {
          _overlayStreamReq = event.req;
          if (_overlayChatAborted) { try { _overlayStreamReq.destroy(); } catch {} _overlayStreamReq = null; }
          continue;
        }
        if (_overlayChatAborted) {
          if (_overlayStreamReq) { try { _overlayStreamReq.destroy(); } catch {} _overlayStreamReq = null; }
          break;
        }
        if (event.type === 'chunk') {
          fullResponse += (event.content || '');
          state.sendToWindow(win, 'overlay-chat:chunk', { text: event.content || '' });
        } else if (event.type === 'done') {
          doneSent = true;
          state.sendToWindow(win, 'overlay-chat:done', { cut: !!event.cut, continuable: event.continuable !== false });
          try {
            const _wc = (text || '').trim().split(/\s+/).filter(Boolean).length;
            const _app = (Array.isArray(selectedApps) && selectedApps[0] && (selectedApps[0].appName || selectedApps[0].name)) || '';
            state.sendToWindow(state.mainWindow, 'command-recorded', { intent: 'general', command: text || '', wordCount: _wc, app: _app });
          } catch {}
        } else if (event.type === 'conversation_saved') {
          state.noteServerConversationSaved(event.conversationId, event.title, { localId: _sendConvId });
          _overlayChatConvId = event.conversationId;
          state.lastActiveConversationId = event.conversationId;
        } else if (event.type === 'file_ready') {
          console.log(`[file] file_ready received → forwarding to overlay: ${event.file?.filename} (${event.file?.size} bytes)`);
          state.sendToWindow(win, 'overlay-chat:file-ready', event.file);
        } else if (event.type === 'images') {
          _overlayImages = event.images;
          state.sendToWindow(win, 'overlay-chat:images', { images: event.images });
        } else if (event.type === 'sources') {
          _overlaySources = event.sources;
          state.sendToWindow(win, 'overlay-chat:sources', { sources: event.sources });
        } else if (event.type === 'action') {
          const _assistant = require('./assistant');
          if (_assistant.isAssistantAction(event.action)) {
            _assistant.logAction(event.action, 'chat');
            _assistant.handleStreamAction(event.action, (r) => state.sendToWindow(win, 'overlay-chat:assistant-result', r), _assistant.chatSurface(win));
          } else {
            state.sendToWindow(win, 'overlay-chat:action-pending', { action: event.action });
          }
        } else if (event.type === 'assistant_offer') {
          require('./assistant').logOffer(event);
        } else if (event.type === 'reminder_created') {
          state.sendToWindow(win, 'overlay-chat:reminder-action', { action: event.type, reminder: event.reminder });
        } else if (event.type === 'task_created' || event.type === 'task_updated' || event.type === 'task_stopped' || event.type === 'task_failed') {
          state.sendToWindow(win, 'overlay-chat:task-action', { action: event.type, task: event.task || null, code: event.code || null, message: event.message || null });
          if (event.type !== 'task_failed') {
            state.sendToWindow(win, 'tasks:changed', {});
            try { require('./tasks').poke(); } catch {}
          }
        } else if (event.type === 'note_created' || event.type === 'note_updated' || event.type === 'note_deleted') {
          state.sendToWindow(win, 'overlay-chat:note-action', { action: event.type, note: event.note });
          _notesUpdatedFromAction(event);
        } else if (event.type === 'dictionary_added') {
          try { if (state.applyDictionaryServerAdd) state.applyDictionaryServerAdd(event.entry); } catch {}
        } else if (event.type === 'rule_suggested' || event.type === 'rule_created' || event.type === 'rule_updated' || event.type === 'rule_deleted') {
          state.sendToWindow(win, 'overlay-chat:rule-action', { action: event.type, rule: event.rule });
        } else if (event.type === 'status') {
          if (!event.step) state.sendToWindow(win, 'overlay-chat:status', { phase: event.phase, label: event.label });
        } else if (event.type === 'step') {
          state.sendToWindow(win, 'overlay-chat:step', event.step);
        } else if (event.type === 'model_used') {
          const _m = event.model || '';
          if (/web\s*search/i.test(_m)) state.sendToWindow(win, 'overlay-chat:status', { phase: 'search', label: 'Searching the web\u2026' });
          else state.sendToWindow(win, 'overlay-chat:status', { phase: 'model', label: `Using ${_m}\u2026`, model: _m, clamped: !!event.clamped });
        } else if (event.type === 'premium_exhausted') {
          state.sendToWindow(win, 'overlay-chat:premium-exhausted', { model: event.model, resetsAt: event.resetsAt, canBuy: !!event.canBuy });
        } else if (event.type === 'error') {
          doneSent = true;
          state.sendToWindow(win, 'overlay-chat:error', { error: event.error || event.message || 'Unknown error', code: event.code || null });
        }
      }
    } catch (e) {
      doneSent = true;
      state.sendToWindow(win, 'overlay-chat:error', { error: e.message });
    }
    if (!doneSent && !_overlayChatAborted) {
      state.sendToWindow(win, 'overlay-chat:done', {});
    }

    if (!_overlayChatAborted && fullResponse) {
      _overlayChatHistory.push({
        role: 'assistant',
        content: fullResponse,
        ts: Date.now(),
        ...(_overlayImages && _overlayImages.length ? { images: _overlayImages } : {}),
        ...(_overlaySources && _overlaySources.length ? { sources: _overlaySources } : {}),
      });
      saveToChatHistory(_overlayChatHistory, null, store, { sessionId: _overlayChatConvId || _sendConvId });
    }
  });

  ipcMain.on('overlay-chat:continue', async () => {
    const win = state.mainWindow;
    if (!win || win.isDestroyed()) return;
    const last = _overlayChatHistory[_overlayChatHistory.length - 1];
    if (!last || last.role !== 'assistant' || !String(last.content || '').trim()) {
      state.sendToWindow(win, 'overlay-chat:error', { error: 'There is no answer here to continue.' });
      return;
    }
    _overlayChatAborted = false;
    _overlayStreamReq = null;
    const prior = String(last.content);
    const _focus = require('../lib/focusTracker');
    const payload = {
      command: '',
      continueAnswer: true,
      conversationHistory: _overlayChatHistory.map((m) => ({ role: m.role, content: m.content })),
      conversationId: _overlayChatConvId || undefined,
      preferredModel: store.get('preferredModel') || 'auto',
      appName: _focus.getFocusedAppName(),
      styleSettings: store.get('styleSettings') || undefined,
      styleContext: _focus.focusedStyleContext(),
    };
    console.log(`[continue] the rest of a ${prior.length}-character answer (main window)`);
    let rest = '';
    let doneSent = false;
    try {
      for await (const event of streamAICommand(payload)) {
        if (event.type === 'stream_req') {
          _overlayStreamReq = event.req;
          if (_overlayChatAborted) { try { _overlayStreamReq.destroy(); } catch {} _overlayStreamReq = null; }
          continue;
        }
        if (_overlayChatAborted) {
          if (_overlayStreamReq) { try { _overlayStreamReq.destroy(); } catch {} _overlayStreamReq = null; }
          break;
        }
        if (event.type === 'chunk') {
          rest += event.content || '';
          state.sendToWindow(win, 'overlay-chat:chunk', { text: event.content || '' });
        } else if (event.type === 'done') {
          doneSent = true;
          state.sendToWindow(win, 'overlay-chat:done', { continued: true, cut: !!event.cut, continuable: event.continuable !== false });
        } else if (event.type === 'error') {
          doneSent = true;
          state.sendToWindow(win, 'overlay-chat:error', { error: event.error || event.message || 'Unknown error', code: event.code || null, continued: true });
          break;
        } else if (event.type === 'interrupted') {
          doneSent = true;
          state.sendToWindow(win, 'overlay-chat:error', { error: 'The connection dropped before the rest came. Try again.', continued: true });
          break;
        } else if (event.type === 'file_ready') {
          state.sendToWindow(win, 'overlay-chat:file-ready', event.file);
        } else if (event.type === 'action') {
          const _assistant = require('./assistant');
          if (!_assistant.isAssistantAction(event.action)) state.sendToWindow(win, 'overlay-chat:action-pending', { action: event.action });
        } else if (event.type === 'reminder_created') {
          state.sendToWindow(win, 'overlay-chat:reminder-action', { action: event.type, reminder: event.reminder });
        } else if (event.type === 'task_created' || event.type === 'task_updated' || event.type === 'task_stopped' || event.type === 'task_failed') {
          state.sendToWindow(win, 'overlay-chat:task-action', { action: event.type, task: event.task || null, code: event.code || null, message: event.message || null });
          if (event.type !== 'task_failed') {
            state.sendToWindow(win, 'tasks:changed', {});
            try { require('./tasks').poke(); } catch {}
          }
        } else if (event.type === 'note_created' || event.type === 'note_updated' || event.type === 'note_deleted') {
          state.sendToWindow(win, 'overlay-chat:note-action', { action: event.type, note: event.note });
          _notesUpdatedFromAction(event);
        } else if (event.type === 'dictionary_added') {
          try { if (state.applyDictionaryServerAdd) state.applyDictionaryServerAdd(event.entry); } catch {}
        } else if (event.type === 'rule_suggested' || event.type === 'rule_created' || event.type === 'rule_updated' || event.type === 'rule_deleted') {
          state.sendToWindow(win, 'overlay-chat:rule-action', { action: event.type, rule: event.rule });
        } else if (event.type === 'premium_exhausted') {
          state.sendToWindow(win, 'overlay-chat:premium-exhausted', { model: event.model, resetsAt: event.resetsAt, canBuy: !!event.canBuy });
        }
      }
    } catch (e) {
      if (!doneSent) { doneSent = true; state.sendToWindow(win, 'overlay-chat:error', { error: e.message, continued: true }); }
    }
    if (!doneSent && !_overlayChatAborted) state.sendToWindow(win, 'overlay-chat:error', { error: "That didn't finish. Try again.", continued: true });
    if (rest && (doneSent || _overlayChatAborted) && last === _overlayChatHistory[_overlayChatHistory.length - 1]) {
      last.content = prior + rest;
      saveToChatHistory(_overlayChatHistory, null, store, { sessionId: _overlayChatConvId });
    }
  });

  ipcMain.on('overlay-chat:cancel', () => {
    _overlayChatAborted = true;
    if (_overlayStreamReq) { try { _overlayStreamReq.destroy(); } catch {} _overlayStreamReq = null; }
  });
  ipcMain.on('overlay-chat:new',    () => { _overlayChatHistory = []; _overlayChatConvId = null; });
  ipcMain.on('overlay-chat:resume', (_, arg) => {
    const msgs = Array.isArray(arg) ? arg : (arg && Array.isArray(arg.msgs) ? arg.msgs : []);
    _overlayChatHistory = [...msgs];
    if (arg && !Array.isArray(arg) && typeof arg.conversationId === 'string' && /^qm_[\w-]{1,120}$/.test(arg.conversationId)) {
      _overlayChatConvId = arg.conversationId;
    }
  });

  const { dialog } = require('electron');
  ipcMain.handle('overlay-chat:attach', async () => {
    const win = state.mainWindow;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [
        { name: 'All Supported', extensions: ['png','jpg','jpeg','gif','webp','bmp','pdf','docx','xlsx','xls','csv','txt','md','json'] },
        { name: 'Images', extensions: ['png','jpg','jpeg','gif','webp','bmp'] },
        { name: 'Documents', extensions: ['pdf','docx','xlsx','xls','csv','txt','md','json'] },
      ],
    });
    if (result.canceled || !result.filePaths?.length) return null;
    const filePath = result.filePaths[0];
    try {
      const parsed = await ipcMain.handlers?.get?.('parse-file')?.(null, { filePath });
      return parsed;
    } catch {
      // Fallback: emit as IPC invoke
      const { ipcMain: _ipc } = require('electron');
      const fs = require('fs');
      const pathMod = require('path');
      const ext = pathMod.extname(filePath).toLowerCase();
      const name = pathMod.basename(filePath);
      const isImage = ['.png','.jpg','.jpeg','.gif','.webp','.bmp'].includes(ext);
      if (isImage) {
        const data = fs.readFileSync(filePath);
        const mimeMap = {'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.bmp':'image/bmp'};
        return { type: 'image', name, base64: data.toString('base64'), mimeType: mimeMap[ext] || 'image/png' };
      }
      const content = fs.readFileSync(filePath, 'utf-8').slice(0, 100000);
      return { type: 'text', name, content };
    }
  });

  return { saveToChatHistory };
}

module.exports = { register };
