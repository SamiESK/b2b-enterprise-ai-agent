'use strict';


const fs = require('fs');
const path = require('path');

const MARKERS_FILENAME = 'speaker-markers.json';

const SELF_MARKERS = ['me', 'you', 'myself'];

function nativeWinDefaults(extra = {}) {
  return {
    windowTitleRegex: null,
    speakingClasses: [],
    speakingNameRegex: null,
    mutedNameRegex: null,
    participantNameRegex: null,
    participantControlTypes: ['ListItem'],
    selfMarkers: SELF_MARKERS,
    maxNodes: 1500,
    maxDepth: 12,
    intervalMs: 800,
    budgetMs: 600,
    staleMs: 4000,
    ...extra,
  };
}

function nativeMacDefaults(extra = {}) {
  return {
    processNames: null,
    windowTitleRegex: null,
    speakingClasses: [],
    speakingNameRegex: null,
    mutedNameRegex: null,
    participantNameRegex: null,
    participantRoles: ['AXRow', 'AXCell'],
    selfMarkers: SELF_MARKERS,
    enableManualAccessibility: true,
    maxNodes: 1500,
    maxDepth: 14,
    budgetMs: 700,
    ...extra,
  };
}

const DEFAULT_MARKERS = {
  zoom: {
    win: nativeWinDefaults(),
    mac: nativeMacDefaults(),
  },
  teams: {
    win: nativeWinDefaults(),
    mac: nativeMacDefaults(),
  },
  slack: {
    win: nativeWinDefaults(),
    mac: nativeMacDefaults(),
  },
  meet: {
    win: nativeWinDefaults({
      maxNodes: 2500, maxDepth: 20, budgetMs: 700,
      participantNameRegex: "^More options for (.+?)(?:['’]s presentation)?$",
    }),
    mac: nativeMacDefaults({
      maxNodes: 3000, maxDepth: 28, budgetMs: 1500,
      participantNameRegex: "^More options for (.+?)(?:['’]s presentation)?$",
    }),
  },
};

const _isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function _clone(v) {
  if (Array.isArray(v)) return v.map(_clone);
  if (_isPlainObject(v)) {
    const out = {};
    for (const k of Object.keys(v)) out[k] = _clone(v[k]);
    return out;
  }
  return v;
}

function deepMerge(base, override) {
  const out = _clone(base);
  if (!_isPlainObject(override)) return out;
  for (const k of Object.keys(override)) {
    const o = override[k];
    if (_isPlainObject(o) && _isPlainObject(out[k])) out[k] = deepMerge(out[k], o);
    else out[k] = _clone(o);
  }
  return out;
}

const _warned = new Set();

function loadMarkers({ userDataDir } = {}) {
  const base = _clone(DEFAULT_MARKERS);
  if (!userDataDir || typeof userDataDir !== 'string') return base;
  const file = path.join(userDataDir, MARKERS_FILENAME);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return base; }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) {
    if (!_warned.has(file)) {
      _warned.add(file);
      console.warn(`[speaker-markers] ignoring malformed ${file}: ${e && e.message}`);
    }
    return base;
  }
  if (!_isPlainObject(parsed)) {
    if (!_warned.has(file)) {
      _warned.add(file);
      console.warn(`[speaker-markers] ignoring ${file}: top level must be an object`);
    }
    return base;
  }
  return deepMerge(base, parsed);
}

function saveMarkerOverride({ userDataDir, key, platform, patch } = {}) {
  if (!userDataDir || typeof userDataDir !== 'string' || !key || !platform || !_isPlainObject(patch)) return null;
  const file = path.join(userDataDir, MARKERS_FILENAME);
  let current = {};
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (_isPlainObject(parsed)) current = parsed;
  } catch { }
  const merged = deepMerge(current, { [key]: { [platform]: patch } });
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(merged, null, 2));
    return file;
  } catch (e) {
    console.warn(`[speaker-markers] could not write ${file}: ${e && e.message}`);
    return null;
  }
}

module.exports = { DEFAULT_MARKERS, loadMarkers, saveMarkerOverride, MARKERS_FILENAME, SELF_MARKERS, deepMerge, nativeWinDefaults, nativeMacDefaults };
