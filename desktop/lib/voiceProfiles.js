'use strict';

/**
 * voiceProfiles — the people QuickMind has heard, by voice, on this machine.
 *
 * One file, <userData>/voice-profiles.bin, ENCRYPTED with Electron's
 * safeStorage (macOS Keychain, Windows DPAPI). Voiceprints are biometric data:
 * they never leave the machine, they are written only through the OS's own
 * encryption, and when that encryption is not available they are not written
 * at all (the store then works for the running meeting and forgets at quit).
 * Every person can be deleted on their own; "wipe data" deletes the file.
 *
 * The maths is voiceMatch.js; this module is the I/O around it plus the
 * per-name registry. Never throws into a meeting: a failure to load is an
 * empty store, a failure to save is a warning.
 */

const fs = require('fs');
const path = require('path');
const vm = require('./voiceMatch');
const { isReservedName } = require('./speakerObservations');
const { collapseRepeatedName } = require('./speakerDrivers/parse');

const FILE = 'voice-profiles.bin';
const VERSION = 1;
const ME = '__me__';

function createVoiceProfiles({ userDataDir, safeStorage: ss, now = () => new Date().toISOString() } = {}) {
  const file = userDataDir ? path.join(userDataDir, FILE) : null;
  const store = ss || (() => { try { return require('electron').safeStorage; } catch { return null; } })();
  const canPersist = () => { try { return !!(file && store && store.isEncryptionAvailable()); } catch { return false; } };

  let people = new Map();   // key → profile
  let me = null;            // the user's own voiceprint, if any
  let loaded = false;
  let dirty = false;

  // Put a stored profile under its name's key. Two that land on one key (only
  // the repair in load() does that) become one person, as rename() merges.
  function add(stored, p) {
    const key = vm.keyOf(p.name);
    const there = people.get(key);
    if (!there) { people.set(key, p); return; }
    const merged = vm.learn(there, stored.centroid, stored.seconds, { now: now() });
    const last = [there.lastSeen, stored.lastSeen].filter(Boolean).sort().pop();
    people.set(key, { ...merged, ...(last ? { lastSeen: last } : {}) });
  }

  function load() {
    if (loaded) return;
    loaded = true;
    if (!canPersist()) return;
    try {
      if (!fs.existsSync(file)) return;
      const json = store.decryptString(fs.readFileSync(file));
      const data = JSON.parse(json);
      if (!data || data.version !== VERSION) return;
      for (const p of Array.isArray(data.people) ? data.people : []) {
        if (!p || !p.name || !Array.isArray(p.centroid)) continue;
        // A NAME READ TWICE OFF THE MEETING WINDOW was learned as a person:
        // "Ibrahim Al-Esawy Ibrahim Al-Esawy" (speakerDrivers/parse.js,
        // collapseRepeatedName). Said once now, merged into the same person if
        // they are also here under the right name, and saved that way.
        const name = collapseRepeatedName(p.name);
        if (name === p.name) { add(p, p); continue; }
        add(p, { ...p, name });
        dirty = true;
      }
      me = data.me && Array.isArray(data.me.centroid) ? data.me : null;
    } catch (e) {
      console.warn('[voice-profiles] could not read the store (starting empty):', e && e.message);
      people = new Map(); me = null;
    }
  }

  function save() {
    if (!dirty) return true;
    if (!canPersist()) return false;
    try {
      const json = JSON.stringify({ version: VERSION, savedAt: now(), people: [...people.values()], me });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, store.encryptString(json));
      dirty = false;
      return true;
    } catch (e) {
      console.warn('[voice-profiles] could not write the store:', e && e.message);
      return false;
    }
  }

  return {
    get file() { return file; },
    get persistent() { return canPersist(); },

    /** [{ name, n, seconds, spread, firstSeen, lastSeen, source }] — never the vectors. */
    list() {
      load();
      return [...people.values()].map((p) => ({ name: p.name, n: p.n, seconds: Math.round(p.seconds || 0), spread: +Number(p.spread || 0).toFixed(3), firstSeen: p.firstSeen, lastSeen: p.lastSeen, source: p.source }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    hasMe() { load(); return !!me; },
    get size() { load(); return people.size; },

    /** Profiles as voiceMatch wants them. */
    profiles() { load(); return [...people.values()]; },

    /**
     * Name a centroid, or null. `roster` is the participant list the screen
     * saw (names; the user's own name excluded by the caller): it narrows the
     * candidates. Returns voiceMatch.match's result.
     */
    match(centroid, { roster = null } = {}) {
      load();
      return vm.match(centroid, [...people.values()], { candidates: roster && roster.length ? roster : null });
    },

    /** The user's own voice against a centroid: the distance, or null without a profile. */
    distanceToMe(centroid) {
      load();
      if (!me || !Array.isArray(centroid) || !centroid.length) return null;
      return +vm.cosDist(vm.l2(centroid), me.centroid).toFixed(3);
    },

    /**
     * Teach a person's profile from one meeting's centroid. `seconds` under
     * MIN_LEARN_SEC teaches nothing (a short sample makes a bad prototype).
     * Reserved labels ("Speaker 3", "Me", "others") are never people.
     */
    learn(name, centroid, seconds, { source = 'screen' } = {}) {
      load();
      const n = String(name || '').trim();
      if (!n || isReservedName(n)) return false;
      if (!(seconds >= vm.MIN_LEARN_SEC)) return false;
      const key = vm.keyOf(n);
      const prev = people.get(key) || null;
      const next = prev ? vm.learn(prev, centroid, seconds, { source, now: now() }) : vm.newProfile(n, centroid, seconds, { source, now: now() });
      if (!next) return false;
      people.set(key, { ...next, name: prev ? prev.name : n });
      dirty = true;
      return true;
    },

    learnMe(centroid, seconds) {
      load();
      if (!(seconds >= vm.MIN_LEARN_SEC)) return false;
      const next = me ? vm.learn(me, centroid, seconds, { source: 'mic', now: now() }) : vm.newProfile(ME, centroid, seconds, { source: 'mic', now: now() });
      if (!next) return false;
      me = next; dirty = true;
      return true;
    },

    /** A person the user renamed or corrected: move their profile under the new name. */
    rename(from, to) {
      load();
      const a = vm.keyOf(from), b = vm.keyOf(to);
      if (!a || !b || a === b || !people.has(a)) return false;
      const p = people.get(a);
      people.delete(a);
      const existing = people.get(b);
      people.set(b, existing ? vm.learn(existing, p.centroid, p.seconds, { source: 'user', now: now() }) : { ...p, name: String(to).trim(), source: 'user' });
      dirty = true;
      return true;
    },

    remove(name) {
      load();
      const ok = people.delete(vm.keyOf(name));
      if (ok) dirty = true;
      return ok;
    },
    removeMe() { load(); const had = !!me; me = null; if (had) dirty = true; return had; },

    /** Everything, including the file. What "wipe data" calls. */
    removeAll() {
      people = new Map(); me = null; dirty = false; loaded = true;
      if (file) { try { fs.unlinkSync(file); } catch {} }
      return true;
    },

    save,
    _state() { load(); return { people: [...people.keys()], me: !!me, dirty }; },
  };
}

module.exports = { createVoiceProfiles, FILE, VERSION };
