'use strict';

const { ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const state = require('../lib/appState');
const { persistActiveConversation } = require('../lib/focusTracker');

function register(deps) {
  const { store, conversationMatcher, detectAndParse, syncLocalToCloud, extractMemoriesFromImport } = deps;

  // Open file picker and parse the selected file
  ipcMain.handle("import-conversations", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: "Import Conversations",
      buttonLabel: "Import",
      filters: [
        { name: "JSON Files", extensions: ["json"] },
        { name: "Text Files", extensions: ["txt"] },
        { name: "All Files", extensions: ["*"] },
      ],
      properties: ["openFile", "multiSelections"],
    });

    if (canceled || !filePaths.length) return { imported: 0, conversations: [] };

    const allParsed = [];

    for (const filePath of filePaths) {
      try {
        const raw = fs.readFileSync(filePath, "utf8");
        let data;
        try { data = JSON.parse(raw); } catch { data = raw; }
        const parsed = detectAndParse(data);
        allParsed.push(...parsed);
        console.log(`[QuickMind] Parsed ${parsed.length} conversations from ${path.basename(filePath)}`);
      } catch (e) {
        console.error("[QuickMind] Import error:", e.message);
      }
    }

    if (allParsed.length === 0) return { imported: 0, conversations: [] };

    // Merge with existing — deduplicate by id
    const existing = store.get("importedConversations", []);
    const existingIds = new Set(existing.map(c => c.id));
    const newOnes = allParsed.filter(c => !existingIds.has(c.id));
    const merged = [...existing, ...newOnes];
    store.set("importedConversations", merged);

    // Warm up new conversations in the background — generates summaries for
    // accurate matching. Fire-and-forget; import returns immediately.
    conversationMatcher.warmupConversations(newOnes);

    return { imported: newOnes.length, total: merged.length, conversations: newOnes };
  });

  // Get all imported conversations (without full messages for performance)
  ipcMain.handle("get-imported-conversations", () => {
    const convos = store.get("importedConversations", []);
    // Return summary only — no full messages
    return convos.map(({ id, title, source, date, messageCount }) => ({
      id, title, source, date, messageCount,
    })).sort((a, b) => new Date(b.date) - new Date(a.date));
  });

  // Get the currently active conversation (for mini-strip to restore state on load)
  ipcMain.handle("get-active-conversation", () => {
    const activeId = store.get("activeConversationId");
    if (!activeId) return null;
    const convos = store.get("importedConversations", []);
    const found = convos.find(c => c.id === activeId);
    if (!found) return null;
    const messages = (found.messages || []).map(m => ({
      role: m.role === 'human' ? 'user' : m.role,
      content: m.content || '',
    }));
    return {
      id: found.id,
      title: found.title || "",
      source: found.source || "",
      messageCount: Math.floor(messages.length / 2),
      conversationHistory: messages,
    };
  });

  // Get full messages for a specific conversation (to load into AI context)
  ipcMain.handle("get-conversation-messages", (_, { id }) => {
    const convos = store.get("importedConversations", []);
    const found = convos.find(c => c.id === id);
    return found ? found.messages : null;
  });

  // Sync conversations saved in overlay localStorage into electron-store
  // so the mini-strip (separate renderer) can read them via get-imported-conversations
  ipcMain.on("sync-local-conversations", (_, { conversations }) => {
    if (!Array.isArray(conversations)) return;
    const existing = store.get("importedConversations", []);
    const existingIds = new Set(existing.map(c => c.id));
    const incomingIds = new Set(conversations.map(c => c.id));
    // Merge: keep existing entries (preserving full messages) for IDs still present,
    // add brand-new ones, and drop any that were removed in the overlay.
    const blacklist = new Set(store.get("deletedConversationIds", []));
    const kept  = existing.filter(c => incomingIds.has(c.id));
    const added = conversations.filter(c => !existingIds.has(c.id) && !blacklist.has(c.id));
    const updated = [...kept, ...added];
    const changed = kept.length !== existing.length || added.length > 0;
    if (changed) {
      store.set("importedConversations", updated);
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        const summary = updated
          .map(({ id, title, source, date, messageCount }) => ({ id, title, source, date, messageCount }))
          .sort((a, b) => new Date(b.date) - new Date(a.date));
        state.miniStripWindow.webContents.send("imported-conversations-updated", summary);
      }
    }
    // Warm up any conversations that don't have summaries yet — covers both
    // newly added ones and any that were imported before warmup existed.
    const needsSummary = updated.filter(c => !c.summaryData);
    conversationMatcher.warmupConversations(needsSummary);
  });

  // Delete an imported conversation — permanently blacklists the id so it
  // cannot be re-added by the overlay's localStorage sync on next startup.
  ipcMain.handle("delete-imported-conversation", (_, { id }) => {
    // 1. Remove from store
    const convos = store.get("importedConversations", []);
    const updated = convos.filter(c => c.id !== id);
    store.set("importedConversations", updated);

    // 2. Add to permanent blacklist
    const blacklist = store.get("deletedConversationIds", []);
    if (!blacklist.includes(id)) {
      store.set("deletedConversationIds", [...blacklist, id]);
    }

    // 3. Tell the overlay to remove it from localStorage too (best-effort — overlay may not be open)
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.mainWindow.webContents.send("remove-local-conversation", { id });
    }

    // 4. Notify both windows to refresh their lists
    const summary = updated
      .map(({ id, title, source, date, messageCount }) => ({ id, title, source, date, messageCount }))
      .sort((a, b) => new Date(b.date) - new Date(a.date));
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send("imported-conversations-updated", summary);
    }
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.mainWindow.webContents.send("imported-conversations-updated", summary);
    }
    return true;
  });

  // Sync imported conversations to server DB and trigger memory extraction
  ipcMain.handle("sync-imported-to-server", async (_, { conversations }) => {
    if (!Array.isArray(conversations) || conversations.length === 0) return { success: true };
    console.log(`[Memory] Syncing ${conversations.length} imported conversation(s) to server...`);
    try {
      // Normalize to server format (source lowercase, date → timestamp)
      const serverConvs = conversations.map(c => ({
        id:           c.id,
        title:        c.title || 'Imported Conversation',
        source:       (c.source || 'custom').toLowerCase(),
        messages:     c.messages || [],
        messageCount: (c.messages || []).length,
        timestamp:    c.date || new Date().toISOString(),
      }));
      await syncLocalToCloud(null, serverConvs);
      console.log(`[Memory] Synced ${serverConvs.length} conversations to DB. Starting memory extraction...`);
      extractMemoriesFromImport(serverConvs)
        .then(r => console.log('[Memory] Extraction result:', JSON.stringify(r)))
        .catch(e => console.error('[Memory] Memory extraction failed:', e.message));
      return { success: true };
    } catch (e) {
      console.error('[Memory] sync-imported-to-server failed:', e.message);
      return { success: false, error: e.message };
    }
  });

  // Load a conversation into the active thread (makes it continuable via follow-up)
  ipcMain.on("load-conversation-as-active", (_, { id }) => {
    // If id is null/undefined, clear imported context
    if (!id) {
      state.lastConversation = [];
      state.lastScreenContext = ""; state.lastScreenCapture = null;
      state.lastImportedConversationMeta = null;
      persistActiveConversation(store, null);

      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send("conversation-loaded", {
          id: null, title: "", source: "", messageCount: 0, conversationHistory: [],
        });
      }
      if (state.mainWindow && !state.mainWindow.isDestroyed()) {
        state.mainWindow.webContents.send("conversation-activated", { id: null });
      }
      return;
    }

    const convos = store.get("importedConversations", []);
    const found = convos.find((c) => c.id === id);
    if (!found) return;

    // Load into lastConversation so follow-up shortcut picks it up
    state.lastConversation = found.messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));
    state.lastScreenContext = ""; state.lastScreenCapture = null;
    state.lastImportedConversationMeta = { id: found.id, title: found.title, source: found.source };
    persistActiveConversation(store, found.id);
    console.log(
      `[QuickMind] Loaded conversation "${found.title}" — ${state.lastConversation.length} messages into active thread`
    );

    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send("conversation-loaded", {
        id: found.id,
        title: found.title,
        source: found.source,
        messageCount: found.messageCount,
        conversationHistory: state.lastConversation,
      });
    }
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.mainWindow.webContents.send("conversation-activated", { id: found.id });
    }
  });
}

module.exports = { register };
