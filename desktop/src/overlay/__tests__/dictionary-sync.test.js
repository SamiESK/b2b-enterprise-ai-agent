import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);

const sync = require_(path.join(desktopRoot, 'lib/dictionarySync.js'));
const { reconcile, addTombstone, clearTombstone, isLocalId, TOMBSTONE_TTL_MS } = sync;

const srv = (id, word) => ({ id, word, created_at: '2026-01-01T00:00:00Z' });

describe('dictionarySync.reconcile', () => {
  it('merges the server list with unsynced local-only entries', () => {
    const r = reconcile({
      serverWords: [srv('u1', 'Supabase')],
      localWords: [{ id: 'local_9', word: 'MiFare' }, srv('u1', 'Supabase')],
    });
    expect(r.words.map((w) => w.word)).toEqual(['MiFare', 'Supabase']);
    expect(r.unsynced.map((w) => w.id)).toEqual(['local_9']);
  });

  it('does not carry a local entry the server already has under the same word', () => {
    const r = reconcile({
      serverWords: [srv('u1', 'Eskirjeh')],
      localWords: [{ id: 'local_9', word: 'eskirjeh' }],
    });
    expect(r.words).toHaveLength(1);
    expect(r.words[0].id).toBe('u1');
  });

  it('suppresses a tombstoned word the server still returns, and asks for a retry', () => {
    const r = reconcile({
      serverWords: [srv('u1', 'Essawy'), srv('u2', 'Sami')],
      localWords: [srv('u2', 'Sami')],
      tombstones: [{ id: 'u1', word: 'Essawy', at: Date.now() }],
    });
    expect(r.words.map((w) => w.word)).toEqual(['Sami']);
    expect(r.retry).toEqual(['u1']);
    expect(r.tombstones.map((t) => t.id)).toEqual(['u1']);
  });

  it('drops the tombstone once the server stops returning the word', () => {
    const r = reconcile({
      serverWords: [srv('u2', 'Sami')],
      localWords: [srv('u2', 'Sami')],
      tombstones: [{ id: 'u1', word: 'Essawy', at: Date.now() }],
    });
    expect(r.retry).toEqual([]);
    expect(r.tombstones).toEqual([]);
  });

  it('expires a tombstone the server never confirmed, instead of retrying forever', () => {
    const now = Date.now();
    const r = reconcile({
      serverWords: [srv('u1', 'Essawy')],
      localWords: [],
      tombstones: [{ id: 'u1', word: 'Essawy', at: now - TOMBSTONE_TTL_MS - 1 }],
      now,
    });
    expect(r.retry).toEqual([]);
    expect(r.words.map((w) => w.word)).toEqual(['Essawy']);
  });

  it('carries local-only fields across a server row, matched by id', () => {
    const r = reconcile({
      serverWords: [srv('u1', 'Trye')],
      localWords: [{ ...srv('u1', 'Trye'), from: 'trey', autoLearned: true }],
    });
    expect(r.words[0]).toMatchObject({ id: 'u1', word: 'Trye', from: 'trey', autoLearned: true });
  });

  it('carries local-only fields when only the word matches (id was swapped on sync)', () => {
    const r = reconcile({
      serverWords: [srv('u1', 'Trye')],
      localWords: [{ id: 'local_3', word: 'trye', from: 'trey', autoLearned: true }],
    });
    expect(r.words).toHaveLength(1);
    expect(r.words[0]).toMatchObject({ id: 'u1', from: 'trey', autoLearned: true });
  });

  it('leaves a server row untouched when no local row matches', () => {
    const r = reconcile({ serverWords: [srv('u1', 'Supabase')], localWords: [] });
    expect(r.words[0]).toEqual(srv('u1', 'Supabase'));
  });

  it('tolerates empty input', () => {
    expect(reconcile()).toEqual({ words: [], retry: [], tombstones: [], unsynced: [] });
  });
});

describe('dictionarySync tombstones', () => {
  it('never tombstones a local-only id — there is no server row to bury', () => {
    expect(addTombstone([], { id: 'local_1', word: 'MiFare' })).toEqual([]);
    expect(isLocalId('local_1')).toBe(true);
    expect(isLocalId('7d3f...')).toBe(false);
  });

  it('records one tombstone per id, replacing an older one', () => {
    let t = addTombstone([], { id: 'u1', word: 'Essawy', now: 1 });
    t = addTombstone(t, { id: 'u1', word: 'Essawy', now: 2 });
    expect(t).toEqual([{ id: 'u1', word: 'Essawy', at: 2 }]);
  });

  it('clears a tombstone by word, case-insensitively', () => {
    const t = addTombstone([], { id: 'u1', word: 'Essawy' });
    expect(clearTombstone(t, { id: null, word: 'essawy' })).toEqual([]);
  });

  it('clears a tombstone by id', () => {
    const t = addTombstone([], { id: 'u1', word: 'Essawy' });
    expect(clearTombstone(t, { id: 'u1' })).toEqual([]);
  });
});

describe('ipc/dictionary wiring', () => {
  const src = readFileSync(path.join(desktopRoot, 'ipc/dictionary.js'), 'utf8');

  it('tombstones before awaiting the server delete', () => {
    const del = src.slice(src.indexOf('async function deleteEntry(id)'));
    expect(del.indexOf('addTombstone')).toBeGreaterThan(-1);
    expect(del.indexOf('addTombstone')).toBeLessThan(del.indexOf('await deleteDictionaryWord'));
  });

  it('skips the server call for local-only ids', () => {
    const del = src.slice(src.indexOf('async function deleteEntry(id)'));
    expect(del).toMatch(/isLocalId\(id\)/);
    expect(del.indexOf('isLocalId(id)')).toBeLessThan(del.indexOf('await deleteDictionaryWord'));
  });

  it('re-issues the delete for words the sync found still on the account', () => {
    expect(src).toMatch(/r\.retry/);
    expect(src).toMatch(/re-issuing DELETE/);
  });

  it('logs rather than swallows an unreachable server on sync', () => {
    expect(src).toMatch(/server unreachable/);
  });

  it('exposes ONE deleter for both the settings page and the auto-learn Undo', () => {
    expect(src).toMatch(/ipcMain\.handle\('dictionary:delete', \(_, \{ id \}\) => deleteEntry\(id\)\)/);
    expect(src).toMatch(/return \{ addEntry, deleteEntry, noteAdded, noteServerAdded \}/);
  });

  it('carries the substitution rule across the local -> server id swap', () => {
    expect(src).toMatch(/lw\.from \? \{ from: lw\.from \}/);
  });
});

describe('a word re-added after being deleted', () => {
  it('is buried forever if the tombstone is not cleared', () => {
    const tombstones = addTombstone([], { id: 'u1', word: 'Alissa' });
    const r = reconcile({
      serverWords: [srv('u1', 'Alissa')],
      localWords: [{ ...srv('u1', 'Alissa'), autoLearned: true }],
      tombstones,
    });
    expect(r.words, 'this is the bug, pinned').toEqual([]);
    expect(r.retry).toEqual(['u1']);
  });

  it('survives once the add clears the tombstone', () => {
    let t = addTombstone([], { id: 'u1', word: 'Alissa' });
    t = clearTombstone(t, { id: null, word: 'alissa' });
    const r = reconcile({
      serverWords: [srv('u1', 'Alissa')],
      localWords: [{ ...srv('u1', 'Alissa'), autoLearned: true }],
      tombstones: t,
    });
    expect(r.words.map((w) => w.word)).toEqual(['Alissa']);
    expect(r.words[0].autoLearned).toBe(true);
    expect(r.retry).toEqual([]);
  });
});

describe('every add path clears the tombstone', () => {
  const dictSrc = readFileSync(path.join(desktopRoot, 'ipc/dictionary.js'), 'utf8');
  const corrSrc = readFileSync(path.join(desktopRoot, 'lib/dictionaryCorrection.js'), 'utf8');

  it('the settings page add clears it', () => {
    expect(dictSrc).toMatch(/clearTombstone\(tombstones\(\), \{ id: null, word: trimmed \}\)/);
  });

  it('auto-learn clears it too', () => {
    expect(dictSrc).toMatch(/function noteAdded\(/);
    expect(dictSrc).toMatch(/return \{ addEntry, deleteEntry, noteAdded, noteServerAdded \}/);
    expect(corrSrc).toMatch(/state\.noteDictionaryWordAdded/);
  });

  it('an accepted suggestion clears by word BEFORE the server answers, and by id after', () => {
    const add = corrSrc.slice(corrSrc.indexOf('async function _commitAdd('));
    const byWord = add.indexOf('_noteAdded({ word })');
    const byId = add.indexOf('_noteAdded({ id: serverEntry.id, word })');
    expect(byWord).toBeGreaterThan(-1);
    expect(byId).toBeGreaterThan(-1);
    expect(byWord).toBeLessThan(byId);
  });
});

describe('the spelling rule (sounds like) follows the account', () => {
  it('a server rule becomes the local `from`, and wins over a stale local one', () => {
    const r = reconcile({
      serverWords: [{ ...srv('u1', 'Priya'), sounds_like: 'pria' }, { ...srv('u2', 'Kubernetes'), sounds_like: 'cubernetes' }],
      localWords: [{ ...srv('u1', 'Priya'), from: 'preeya' }],
    });
    expect(r.words.find((w) => w.id === 'u1').from).toBe('pria');
    expect(r.words.find((w) => w.id === 'u2').from).toBe('cubernetes');
  });

  it('a rule only this computer knows is kept until the server has one', () => {
    const r = reconcile({
      serverWords: [srv('u1', 'Priya')],
      localWords: [{ ...srv('u1', 'Priya'), from: 'pria', autoLearned: true }],
    });
    expect(r.words[0].from).toBe('pria');
    expect(r.words[0].autoLearned).toBe(true);
  });

  it('the Dictionary page saves sounds-like as a rule on the word, never as a second word', () => {
    const page = readFileSync(path.join(desktopRoot, 'src/overlay/dictionary.js'), 'utf8');
    expect(page).toMatch(/addDictionaryWord\(word, soundsLike \|\| undefined\)/);
    expect(page).not.toMatch(/addDictionaryWord\(soundsLike\)/);
    const ipc = readFileSync(path.join(desktopRoot, 'ipc/dictionary.js'), 'utf8');
    expect(ipc).toMatch(/ipcMain\.handle\('dictionary:add', \(_, \{ word, soundsLike \}\) => addEntry\(word, soundsLike\)\)/);
    expect(readFileSync(path.join(desktopRoot, 'preload.js'), 'utf8')).toMatch(/addDictionaryWord: +\(word, soundsLike\) =>/);
  });

  it('a word QuickMind added from a chat reaches the local copy in every stream consumer', () => {
    for (const f of ['ipc/pill.js', 'ipc/strip.js', 'ipc/conversations.js']) {
      expect(readFileSync(path.join(desktopRoot, f), 'utf8'), f).toMatch(/dictionary_added[\s\S]{0,300}applyDictionaryServerAdd\(event\.entry\)/);
    }
    expect(readFileSync(path.join(desktopRoot, 'main.js'), 'utf8')).toMatch(/state\.applyDictionaryServerAdd = /);
  });
});
