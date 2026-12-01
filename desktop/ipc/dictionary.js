'use strict';

const { ipcMain } = require('electron');
const {
  isLocalId,
  addTombstone,
  clearTombstone,
  reconcile,
} = require('../lib/dictionarySync');

// Deletions the server has not confirmed yet. See lib/dictionarySync.js.
const TOMBSTONE_KEY = 'dictionaryTombstones';

function register({ store, getDictionary, addDictionaryWord, deleteDictionaryWord }) {
  const tombstones = () => store.get(TOMBSTONE_KEY, []) || [];

  async function syncFromServer() {
    const localWords = store.get('dictionary', []);

    let serverWords;
    try {
      serverWords = await getDictionary();
    } catch (err) {
      // The local copy is all we have. SAY SO — this used to return silently,
      // so the settings page looked authoritative while it was showing a list
      // the account had never confirmed.
      console.error(`[Dictionary] sync — server unreachable (${err.message}); showing the local copy only`);
      return localWords;
    }

    const r = reconcile({ serverWords, localWords, tombstones: tombstones() });
    store.set('dictionary', r.words);
    store.set(TOMBSTONE_KEY, r.tombstones);

    // Spelling rules learned on this computer before the server could store
    // them: push each one up once, so the account (and every other computer)
    // has it. The add route dedupes and only sets the rule on the row.
    for (const sw of serverWords) {
      if (sw.sounds_like) continue;
      const local = r.words.find((w) => w.id === sw.id && w.from);
      if (!local) continue;
      Promise.resolve()
        .then(() => addDictionaryWord(sw.word, local.from))
        .then(() => console.log(`[Dictionary] sync — spelling rule "${local.from}" → "${sw.word}" saved to the account`))
        .catch(() => { /* retried on the next sync */ });
    }

    // A word the user deleted that the server still returns means the DELETE
    // never landed (401, 500, or still queued). Fire it again — every sync,
    // until the server stops returning it.
    if (r.retry.length > 0) {
      console.warn(`[Dictionary] sync — ${r.retry.length} deleted word(s) still on the account; re-issuing DELETE`);
      for (const id of r.retry) {
        Promise.resolve()
          .then(() => deleteDictionaryWord(id))
          .then(() => console.log(`[Dictionary] retry delete ${id} — sent`))
          .catch((e) => console.error(`[Dictionary] retry delete ${id} failed: ${e.message}`));
      }
    }

    // Push entries that only ever existed locally (auto-learned while the
    // server was down) so future restarts don't have to carry them.
    if (r.unsynced.length > 0) {
      Promise.all(r.unsynced.map(async (lw) => {
        try {
          const serverEntry = await addDictionaryWord(lw.word, lw.from);
          if (!serverEntry) return;
          const current = store.get('dictionary', []);
          store.set('dictionary', current.map((w) =>
            // Carry the local-only fields across the id swap — `from` is the
            // substitution rule and the server has no column for it.
            w.id === lw.id
              ? { ...serverEntry, autoLearned: lw.autoLearned, ...(lw.from ? { from: lw.from } : {}) }
              : w
          ));
        } catch { /* stays local-only; retried on the next sync */ }
      })).catch(() => {});
    }

    return store.get('dictionary', []);
  }

  ipcMain.handle('dictionary:get', () => syncFromServer());

  /**
   * Add one word, locally and on the account.
   *
   * A FUNCTION for the same reason `deleteEntry` is: the Dictionary settings
   * page reaches it over IPC, and the right-click menu's "Add to Dictionary"
   * (lib/windowManager.js attachContextMenu) reaches it from main, where there
   * is no renderer to invoke through. The tombstone-clearing below is the rule
   * that must not exist twice — see `noteAdded`.
   */
  async function addEntry(word, soundsLike) {
    if (!word || !word.trim()) return null;
    const trimmed = word.trim();
    // How it comes out wrong ("pria" for "Priya"): the spelling rule that
    // _applyDictionarySubstitutions (ipc/pill.js) swaps for the word.
    const from = soundsLike && String(soundsLike).trim() && String(soundsLike).trim().toLowerCase() !== trimmed.toLowerCase()
      ? String(soundsLike).trim() : null;
    const words = store.get('dictionary', []);
    // Already present locally (case-insensitive): only a new spelling rule is news.
    const dup = words.find((w) => w.word.toLowerCase() === trimmed.toLowerCase());
    if (dup) {
      if (!from || dup.from === from) return dup;
      store.set('dictionary', words.map((w) => (w === dup ? { ...w, from } : w)));
      if (!isLocalId(dup.id)) addDictionaryWord(dup.word, from).catch(() => { /* next sync pushes it */ });
      return { ...dup, from };
    }

    // Deliberately re-adding a word cancels any pending deletion of it. The
    // server dedupes case-insensitively and hands back the row it never
    // deleted, so a stale tombstone would bury the word again on the next sync.
    store.set(TOMBSTONE_KEY, clearTombstone(tombstones(), { id: null, word: trimmed }));

    try {
      const saved = await addDictionaryWord(trimmed, from);
      if (saved) {
        const entry = from ? { ...saved, from } : saved;
        store.set(TOMBSTONE_KEY, clearTombstone(tombstones(), { id: entry.id, word: trimmed }));
        store.set('dictionary', [entry, ...words]);
        return entry;
      }
    } catch {
      // Server unavailable — persist locally with a temporary ID so dictation still benefits
      const localEntry = {
        id: `local_${Date.now()}_${Math.random().toString(36).slice(2)}`,
        word: trimmed,
        created_at: new Date().toISOString(),
        ...(from ? { from } : {}),
      };
      store.set('dictionary', [localEntry, ...words]);
      return localEntry;
    }
    return null;
  }

  ipcMain.handle('dictionary:add', (_, { word, soundsLike }) => addEntry(word, soundsLike));

  /**
   * Remove one word, locally and on the account.
   *
   * A FUNCTION, not just an IPC handler, because two callers need it: the
   * Dictionary settings page (over IPC) and the auto-learn Undo (in main, with
   * no renderer in the loop). A second copy of this would be a second copy of
   * the tombstone rule, which is the whole reason a deleted word used to come
   * back.
   */
  async function deleteEntry(id) {
    const words = store.get('dictionary', []);
    const hit = words.find((w) => w.id === id);
    store.set('dictionary', words.filter((w) => w.id !== id));

    // A `local_` id only ever existed in electron-store. The server's id column
    // is a UUID, so sending one there is a guaranteed 500 for a row that isn't
    // there. Nothing to delete remotely.
    if (!hit || isLocalId(id)) {
      console.log(`[Dictionary] delete "${hit ? hit.word : id}" — local-only entry, no server row`);
      return { success: true, server: 'skipped' };
    }

    // Tombstone BEFORE the call, and unconditionally. A network failure doesn't
    // throw here — apiClient queues the DELETE and resolves with {} — so "no
    // exception" is not evidence the row is gone. The tombstone is dropped by
    // the next sync that finds the server no longer returning it.
    store.set(TOMBSTONE_KEY, addTombstone(tombstones(), { id, word: hit.word }));

    try {
      const res = await deleteDictionaryWord(id);
      // The route reports rowCount, so 0 distinguishes "deleted" from "the row
      // wasn't yours / wasn't there" — both of which used to return success.
      const n = res && typeof res.deleted === 'number' ? res.deleted : null;
      if (n === 0) {
        console.warn(`[Dictionary] delete "${hit.word}" (${id}) — server matched 0 rows`);
      } else {
        console.log(`[Dictionary] delete "${hit.word}" (${id}) — server ok${n === null ? ' (queued or legacy server)' : ''}`);
      }
      return { success: true, server: 'ok', deleted: n };
    } catch (err) {
      console.error(`[Dictionary] delete "${hit.word}" (${id}) — SERVER DELETE FAILED: ${err.message} — tombstoned, will retry on next sync`);
      return { success: true, server: 'failed', error: err.message };
    }
  }

  ipcMain.handle('dictionary:delete', (_, { id }) => deleteEntry(id));

  /**
   * A word entered the dictionary again — cancel any pending deletion of it.
   *
   * WHY THIS IS A FUNCTION AND NOT A LINE INSIDE `dictionary:add`: auto-learn
   * does not go through that handler. It calls the apiClient directly, so it
   * skipped the clearing and produced a word that could never come back —
   * delete it in Settings, dictate it again, and the server (deduping
   * case-insensitively) hands back THE SAME ROW it never deleted. The local
   * entry then carries a tombstoned id, the next sync buries it out of the list
   * and out of the store, and fires another DELETE at it. Forever.
   *
   * Called TWICE per add, deliberately: by word before the server answers
   * (which is all we know then) and by id once it has (which is what `reconcile`
   * actually matches on).
   */
  function noteAdded({ id, word }) {
    const before = tombstones();
    const after = clearTombstone(before, { id: id || null, word: word || null });
    if (after.length === before.length) return false;
    store.set(TOMBSTONE_KEY, after);
    console.log(`[Dictionary] "${word || id}" added back — pending deletion cancelled`);
    return true;
  }

  /**
   * The server already added this word ("add Priya to my dictionary" in a
   * chat, routes/ai.js [DICT_ADD]). Fold it into the local copy now, so the
   * very next dictation listens for it, instead of waiting for the next sync.
   */
  function noteServerAdded(serverEntry) {
    if (!serverEntry || !serverEntry.id || !serverEntry.word) return null;
    noteAdded({ id: serverEntry.id, word: serverEntry.word });
    const words = store.get('dictionary', []);
    const lw = String(serverEntry.word).toLowerCase();
    const rest = words.filter((w) => w.id !== serverEntry.id && String(w.word || '').toLowerCase() !== lw);
    const prev = words.find((w) => w.id === serverEntry.id || String(w.word || '').toLowerCase() === lw);
    const entry = { ...(prev || {}), ...serverEntry, id: serverEntry.id };
    if (serverEntry.sounds_like) entry.from = serverEntry.sounds_like;
    store.set('dictionary', [entry, ...rest]);
    console.log(`[Dictionary] "${entry.word}" added from a chat${entry.from ? ` (heard as "${entry.from}")` : ''}`);
    return entry;
  }

  return { addEntry, deleteEntry, noteAdded, noteServerAdded };
}

module.exports = { register };
