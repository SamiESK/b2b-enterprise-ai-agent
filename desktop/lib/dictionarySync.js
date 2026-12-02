'use strict';


const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const LOCAL_ONLY_FIELDS = ['from', 'autoLearned'];

const lc = (s) => String(s || '').toLowerCase();

function isLocalId(id) {
  return typeof id === 'string' && id.startsWith('local_');
}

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

function withServerRule(out, serverWord) {
  if (serverWord && serverWord.sounds_like) out.from = serverWord.sounds_like;
  return out;
}

function addTombstone(tombstones, { id, word, now = Date.now() }) {
  if (!id || isLocalId(id)) return tombstones.slice();
  return [...tombstones.filter((t) => t && t.id !== id), { id, word: word || '', at: now }];
}

function clearTombstone(tombstones, { id, word }) {
  return tombstones.filter(
    (t) => t && t.id !== id && (!word || lc(t.word) !== lc(word))
  );
}

function reconcile({ serverWords = [], localWords = [], tombstones = [], now = Date.now() } = {}) {
  const live = (tombstones || []).filter(
    (t) => t && t.id && now - (t.at || 0) < TOMBSTONE_TTL_MS
  );
  const buried = new Set(live.map((t) => t.id));

  const retry = serverWords.filter((w) => buried.has(w.id)).map((w) => w.id);
  const kept = serverWords
    .filter((w) => !buried.has(w.id))
    .map((w) => carryLocalFields(w, localWords));

  const serverHas = new Set(serverWords.map((w) => lc(w.word)));
  const unsynced = localWords.filter((w) => isLocalId(w.id) && !serverHas.has(lc(w.word)));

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
