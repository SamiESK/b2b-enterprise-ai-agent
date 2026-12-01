'use strict';

/**
 * Dictionary sync reconciliation — the pure core of `ipc/dictionary.js`.
 *
 * The account's dictionary lives in two places: the `dictionary` table on the
 * server (id/word/created_at) and electron-store on this machine. Every startup
 * and every open of the Dictionary settings page reconciles them, and that
 * reconciliation used to be one line:
 *
 *     store.set('dictionary', [...localOnly, ...serverWords]);
 *
 * which has two data-losing consequences:
 *
 *  1. **A deleted word comes back.** The delete removes the local row first and
 *     then fires the server DELETE inside a `catch {}`. If that call 401s, 500s
 *     or is still sitting in the offline write queue, the row survives on the
 *     account — and the very next sync pulls it straight back down. To the user
 *     that reads as "I deleted it and it returned", with nothing in the log.
 *  2. **Substitution rules are erased.** `from` (the misheard spelling that
 *     should be swapped) and `autoLearned` were only on this machine. The
 *     server now keeps `from` too, as `sounds_like` (withServerRule), but
 *     rows from before that, and `autoLearned`, still live only here. Overwriting the local row with the
 *     server row therefore wiped every substitution rule on every sync.
 *
 * Both are fixed here: deletions leave a tombstone that suppresses (and retries)
 * the row until the server confirms it is gone, and local-only fields are
 * carried across the server row rather than replaced by it.
 */

// A tombstone that the server has never confirmed after a month is not a
// pending delete any more, it's a leak. The word is long gone from the local
// list either way; expiring only stops us re-issuing a DELETE forever.
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Fields the server does not store, so they must survive a sync locally.
const LOCAL_ONLY_FIELDS = ['from', 'autoLearned'];

const lc = (s) => String(s || '').toLowerCase();

/** Ids minted client-side when the server was unreachable. Never valid server ids. */
function isLocalId(id) {
  return typeof id === 'string' && id.startsWith('local_');
}

/**
 * Copy the local-only fields of a matching local row onto a server row.
 * Matches by id first, then by word — an auto-learned entry's `local_` id is
 * replaced by the server's UUID once it syncs, so the word is the only link.
 */
function carryLocalFields(serverWord, localWords) {
  const match =
    localWords.find((w) => w.id === serverWord.id) ||
    localWords.find((w) => lc(w.word) === lc(serverWord.word));
  if (!match) return withServerRule({ ...serverWord }, serverWord);
  const out = { ...serverWord };
  for (const f of LOCAL_ONLY_FIELDS) {
    if (match[f] !== undefined) out[f] = match[f];
  }
  return withServerRule(out, serverWord);
}

/**
 * The server now stores the misheard spelling (`sounds_like`); when it has
 * one, it is the account's truth and becomes the local `from` rule.
 */
function withServerRule(out, serverWord) {
  if (serverWord && serverWord.sounds_like) out.from = serverWord.sounds_like;
  return out;
}

/**
 * Record a deletion so a sync cannot resurrect it before the server confirms.
 * @returns {Array} the next tombstone list
 */
function addTombstone(tombstones, { id, word, now = Date.now() }) {
  if (!id || isLocalId(id)) return tombstones.slice();
  return [...tombstones.filter((t) => t && t.id !== id), { id, word: word || '', at: now }];
}

/**
 * Forget a deletion. Called when the user deliberately re-adds the word — the
 * server dedupes case-insensitively and hands back the SAME row it never
 * deleted, so without this the freshly re-added word would be buried again on
 * the next sync and appear to add itself and then vanish.
 */
function clearTombstone(tombstones, { id, word }) {
  return tombstones.filter(
    (t) => t && t.id !== id && (!word || lc(t.word) !== lc(word))
  );
}

/**
 * Merge the server's list with the local one.
 *
 * @returns {{words: Array, retry: string[], tombstones: Array, unsynced: Array}}
 *   words      — the list to persist
 *   retry      — server ids the user deleted that the server still returns
 *   tombstones — the next tombstone list (confirmed deletes dropped)
 *   unsynced   — local rows that never reached the server
 */
function reconcile({ serverWords = [], localWords = [], tombstones = [], now = Date.now() } = {}) {
  const live = (tombstones || []).filter(
    (t) => t && t.id && now - (t.at || 0) < TOMBSTONE_TTL_MS
  );
  const buried = new Set(live.map((t) => t.id));

  // Still on the server = the DELETE never landed. Suppress it locally and tell
  // the caller to fire the delete again.
  const retry = serverWords.filter((w) => buried.has(w.id)).map((w) => w.id);
  const kept = serverWords
    .filter((w) => !buried.has(w.id))
    .map((w) => carryLocalFields(w, localWords));

  // Entries saved locally (auto-learned while offline) that the server has not
  // seen yet. Matched by word, because the ids differ by definition.
  const serverHas = new Set(serverWords.map((w) => lc(w.word)));
  const unsynced = localWords.filter((w) => isLocalId(w.id) && !serverHas.has(lc(w.word)));

  // The server stopped returning it — the delete is confirmed, drop the marker.
  const serverIds = new Set(serverWords.map((w) => w.id));
  const nextTombstones = live.filter((t) => serverIds.has(t.id));

  return { words: [...unsynced, ...kept], retry, tombstones: nextTombstones, unsynced };
}

module.exports = {
  TOMBSTONE_TTL_MS,
  LOCAL_ONLY_FIELDS,
  isLocalId,
  carryLocalFields,
  addTombstone,
  clearTombstone,
  reconcile,
};
