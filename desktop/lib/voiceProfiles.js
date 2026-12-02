'use strict';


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

  let people = new Map();
  let me = null;
  let loaded = false;
  let dirty = false;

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

    list() {
      load();
      return [...people.values()].map((p) => ({ name: p.name, n: p.n, seconds: Math.round(p.seconds || 0), spread: +Number(p.spread || 0).toFixed(3), firstSeen: p.firstSeen, lastSeen: p.lastSeen, source: p.source }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    hasMe() { load(); return !!me; },
    get size() { load(); return people.size; },

    profiles() { load(); return [...people.values()]; },

    match(centroid, { roster = null } = {}) {
      load();
      return vm.match(centroid, [...people.values()], { candidates: roster && roster.length ? roster : null });
    },

    distanceToMe(centroid) {
      load();
      if (!me || !Array.isArray(centroid) || !centroid.length) return null;
      return +vm.cosDist(vm.l2(centroid), me.centroid).toFixed(3);
    },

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
