'use strict';

const { ipcMain } = require('electron');

function register({ store, getSnippets, addSnippet, deleteSnippet }) {
  // Sync server snippets into local cache — called on login/startup
  async function syncFromServer() {
    try {
      const snippets = await getSnippets();
      store.set('snippets', snippets);
      return snippets;
    } catch {
      // Offline or unauthenticated — return local cache silently
      return store.get('snippets', []);
    }
  }

  ipcMain.handle('snippets:get', () => syncFromServer());

  ipcMain.handle('snippets:add', async (_, { trigger, expansion }) => {
    if (!trigger || !expansion) return null;
    try {
      const snippet = await addSnippet(trigger.trim(), expansion);
      if (snippet) {
        const snippets = store.get('snippets', []);
        store.set('snippets', [...snippets, snippet]);
        return snippet;
      }
    } catch (err) {
      console.error('[Snippets] Failed to save to server:', err.message);
    }
    return null;
  });

  ipcMain.handle('snippets:delete', async (_, { id }) => {
    // Remove from local cache immediately so pill matching reflects it right away
    const snippets = store.get('snippets', []);
    store.set('snippets', snippets.filter(s => s.id !== id));
    try {
      await deleteSnippet(id);
    } catch (err) {
      console.error('[Snippets] Failed to delete from server:', err.message);
    }
    return { success: true };
  });
}

module.exports = { register };
