'use strict';

const { ipcMain } = require('electron');
const {
  isLocalId,
  addTombstone,
  clearTombstone,
  reconcile,
} = require('../lib/dictionarySync');

const TOMBSTONE_KEY = 'dictionaryTombstones';

function register({ store, getDictionary, addDictionaryWord, deleteDictionaryWord }) {
  const tombstones = () => store.get(TOMBSTONE_KEY, []) || [];

  async function syncFromServer() {
    const localWords = store.get('dictionary', []);

    let serverWords;
    try {
      serverWords = await getDictionary();
    } catch (err) {
      console.error(`[Dictionary] sync — server unreachable (${err.message}); showing the local copy only`);
      return localWords;
    }

    const r = reconcile({ serverWords, localWords, tombstones: tombstones() });
    store.set('dictionary', r.words);
    store.set(TOMBSTONE_KEY, r.tombstones);

    for (const sw of serverWords) {
      if (sw.sounds_like) continue;
      const local = r.words.find((w) => w.id === sw.id && w.from);
      if (!local) continue;
      Promise.resolve()
        .then(() => addDictionaryWord(sw.word, local.from))
        .then(() => console.log(`[Dictionary] sync — spelling rule "${local.from}" → "${sw.word}" saved to the account`))
        .catch(() => { });
    }

    if (r.retry.length > 0) {
      console.warn(`[Dictionary] sync — ${r.retry.length} deleted word(s) still on the account; re-issuing DELETE`);
      for (const id of r.retry) {
        Promise.resolve()
          .then(() => deleteDictionaryWord(id))
          .then(() => console.log(`[Dictionary] retry delete ${id} — sent`))
          .catch((e) => console.error(`[Dictionary] retry delete ${id} failed: ${e.message}`));
      }
    }

    if (r.unsynced.length > 0) {
      Promise.all(r.unsynced.map(async (lw) => {
        try {
          const serverEntry = await addDictionaryWord(lw.word, lw.from);
          if (!serverEntry) return;
          const current = store.get('dictionary', []);
          store.set('dictionary', current.map((w) =>
            w.id === lw.id
              ? { ...serverEntry, autoLearned: lw.autoLearned, ...(lw.from ? { from: lw.from } : {}) }
              : w
          ));
        } catch { }
      })).catch(() => {});
    }

    return store.get('dictionary', []);
  }

  ipcMain.handle('dictionary:get', () => syncFromServer());

  async function addEntry(word, soundsLike) {
    if (!word || !word.trim()) return null;
    const trimmed = word.trim();
    const from = soundsLike && String(soundsLike).trim() && String(soundsLike).trim().toLowerCase() !== trimmed.toLowerCase()
      ? String(soundsLike).trim() : null;
    const words = store.get('dictionary', []);
    const dup = words.find((w) => w.word.toLowerCase() === trimmed.toLowerCase());
    if (dup) {
      if (!from || dup.from === from) return dup;
      store.set('dictionary', words.map((w) => (w === dup ? { ...w, from } : w)));
      if (!isLocalId(dup.id)) addDictionaryWord(dup.word, from).catch(() => { });
      return { ...dup, from };
    }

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

  async function deleteEntry(id) {
    const words = store.get('dictionary', []);
    const hit = words.find((w) => w.id === id);
    store.set('dictionary', words.filter((w) => w.id !== id));

    if (!hit || isLocalId(id)) {
      console.log(`[Dictionary] delete "${hit ? hit.word : id}" — local-only entry, no server row`);
      return { success: true, server: 'skipped' };
    }

    store.set(TOMBSTONE_KEY, addTombstone(tombstones(), { id, word: hit.word }));

    try {
      const res = await deleteDictionaryWord(id);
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

  function noteAdded({ id, word }) {
    const before = tombstones();
    const after = clearTombstone(before, { id: id || null, word: word || null });
    if (after.length === before.length) return false;
    store.set(TOMBSTONE_KEY, after);
    console.log(`[Dictionary] "${word || id}" added back — pending deletion cancelled`);
    return true;
  }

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
