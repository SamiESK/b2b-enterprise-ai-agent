'use strict';


const { SELF_MARKERS } = require('../speakerMarkers');


const TAG_RE = new RegExp(
  '^(?:'
  + 'host|co-?host|organi[sz]er|presenter|guest|attendee|panelist|'
  + 'me|you|myself|'
  + 'screen ?sharing|sharing(?: screen)?|is sharing|recording|'
  + '(?:computer |phone |device )?audio (?:un)?muted|(?:un)?muted|audio (?:on|off)|'
  + 'video (?:on|off)|camera (?:on|off)|'
  + '(?:is )?(?:speaking|talking)|active speaker|'
  + 'raised hand|hand raised|hand up|'
  + '(?:not )?connected|in waiting room|joining'
  + ')$', 'i');

const _collapse = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

function _isSelfTag(part, selfMarkers) {
  const p = _collapse(part).toLowerCase();
  return (selfMarkers || SELF_MARKERS).some((m) => String(m).toLowerCase() === p);
}
function _isTag(part, selfMarkers) { return TAG_RE.test(_collapse(part)) || _isSelfTag(part, selfMarkers); }

function collapseRepeatedName(raw) {
  const s = _collapse(raw);
  const words = s.split(' ');
  if (words.length >= 4 && words.length % 2 === 0) {
    const a = words.slice(0, words.length / 2).join(' ');
    if (a.toLowerCase() === words.slice(words.length / 2).join(' ').toLowerCase()) return a;
  }
  if (s.length % 2 === 0) {
    const a = s.slice(0, s.length / 2);
    if (a.includes(' ') && a.toLowerCase() === s.slice(s.length / 2).toLowerCase()) return a.trim();
  }
  return s;
}

function normalizeName(raw, selfMarkers) {
  let s = _collapse(raw);
  let self = false;
  for (let guard = 0; guard < 8 && s; guard++) {
    let changed = false;
    const paren = /\s*\(([^()]*)\)\s*$/.exec(s);
    if (paren) {
      const parts = paren[1].split(/\s*[,;&/]\s*|\s+and\s+/i).filter(Boolean);
      if (parts.length && parts.every((p) => _isTag(p, selfMarkers))) {
        if (parts.some((p) => _isSelfTag(p, selfMarkers))) self = true;
        s = s.slice(0, paren.index).trim();
        changed = true;
      }
    }
    const tail = /\s*(?:,|\||·|•|\s[-‐-―]\s)\s*([^,|·•]+?)\s*$/.exec(s);
    if (!changed && tail && _isTag(tail[1], selfMarkers)) {
      if (_isSelfTag(tail[1], selfMarkers)) self = true;
      s = s.slice(0, tail.index).trim();
      changed = true;
    }
    if (!changed) break;
  }
  s = collapseRepeatedName(s);
  if (s && _isSelfTag(s, selfMarkers)) { self = true; s = ''; }
  return { name: s, self };
}

const NAME_SHAPE = /^(?=.*\p{L})[\p{L}\p{M}\p{N}'’.\- ]{1,80}(?:\s*\([^()]{1,40}\))?$/u;
function looksLikeName(name) {
  const n = _collapse(name);
  if (n.length < 2 || n.length > 80) return false;
  if (!NAME_SHAPE.test(n)) return false;
  return n.split(' ').length <= 6;
}

function dedupeParticipants(list) {
  const out = [];
  const idx = new Map();
  for (const p of list || []) {
    if (!p || !p.name) continue;
    const key = p.name.toLowerCase();
    const at = idx.get(key);
    if (at === undefined) { idx.set(key, out.length); out.push({ name: p.name, self: !!p.self }); }
    else if (p.self) out[at].self = true;
  }
  return out;
}

function dedupeNames(list) {
  const seen = new Set();
  const out = [];
  for (const n of list || []) {
    const s = _collapse(n);
    if (!s) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}


function compileRegex(src) {
  if (src instanceof RegExp) return src;
  if (typeof src !== 'string' || !src.trim()) return null;
  try { return new RegExp(src, 'iu'); } catch {}
  try { return new RegExp(src, 'i'); } catch {}
  return null;
}

function _safeMatch(re, s) {
  try { return re.exec(s); } catch { return null; }
}

function nameFromMatch(name, m) {
  if (!m) return '';
  if (m.length > 1 && m[1] !== undefined) return _collapse(m[1]);
  return _collapse(name.slice(0, m.index) + ' ' + name.slice(m.index + m[0].length));
}


function classTokens(v) {
  if (Array.isArray(v)) return v.map((c) => _collapse(c)).filter(Boolean);
  return _collapse(v).split(' ').filter(Boolean);
}

function hasAnyClass(tokens, wanted) {
  if (!tokens || !tokens.length || !wanted || !wanted.length) return false;
  return wanted.some((w) => tokens.includes(w));
}


function resolveParents(nodes) {
  const out = new Array(nodes.length);
  const explicit = nodes.every((n) => n && Number.isInteger(n.parent));
  if (explicit) {
    for (let i = 0; i < nodes.length; i++) {
      const p = nodes[i].parent;
      out[i] = p >= 0 && p < nodes.length && p !== i ? p : -1;
    }
    return out;
  }
  const lastAtDepth = [];
  for (let i = 0; i < nodes.length; i++) {
    const d = Number.isInteger(nodes[i] && nodes[i].depth) ? nodes[i].depth : 0;
    out[i] = d > 0 && lastAtDepth[d - 1] !== undefined ? lastAtDepth[d - 1] : -1;
    lastAtDepth[d] = i;
    lastAtDepth.length = d + 1;
  }
  return out;
}

function _childrenIndex(parents) {
  const kids = new Array(parents.length);
  for (let i = 0; i < parents.length; i++) {
    const p = parents[i];
    if (p >= 0) (kids[p] || (kids[p] = [])).push(i);
  }
  return kids;
}

const CONTROL_KINDS = new Set([
  'button', 'pushbutton', 'menubutton', 'splitbutton', 'popupbutton', 'menuitem',
  'checkbox', 'checkbutton', 'radiobutton', 'slider', 'spinner', 'spinbutton',
  'tab', 'tabitem', 'pagetab', 'hyperlink', 'link', 'combobox', 'dropdown',
  'droplist', 'edit', 'editabletext', 'textfield', 'textarea', 'searchfield',
  'scrollbar', 'image', 'graphic', 'toggle', 'switch', 'progressbar',
  'separator', 'toolbar', 'menubar', 'menu',
]);
function normalizeKind(kind) {
  return _collapse(kind).toLowerCase().replace(/[^a-z]/g, '').replace(/^ax/, '');
}
function isControlKind(kind) { return CONTROL_KINDS.has(normalizeKind(kind)); }

function _subtreeName(nodes, kids, root, selfMarkers) {
  const queue = [root];
  let fallback = null;
  let visited = 0;
  while (queue.length && visited < 400) {
    const i = queue.shift();
    visited++;
    const raw = i === root || !isControlKind(nodes[i].kind) ? nodes[i].name : '';
    if (raw) {
      const norm = normalizeName(raw, selfMarkers);
      if (norm.name && looksLikeName(norm.name)) return norm;
      if (norm.name && !fallback) fallback = norm;
    }
    const c = kids[i];
    if (c) for (const k of c) queue.push(k);
  }
  return fallback;
}

function _subtreeMatch(nodes, kids, root, participantRe, selfMarkers) {
  const queue = [root];
  let visited = 0;
  while (queue.length && visited < 400) {
    const i = queue.shift();
    visited++;
    const raw = nodes[i].name;
    if (raw) {
      const m = _safeMatch(participantRe, raw);
      if (m) return normalizeName(nameFromMatch(raw, m) || raw, selfMarkers);
    }
    const c = kids[i];
    if (c) for (const k of c) queue.push(k);
  }
  return null;
}

function _tileName(nodes, kids, parents, i, participantRe, selfMarkers) {
  const roots = parents[i] >= 0 ? [i, parents[i]] : [i];
  if (participantRe) {
    for (const r of roots) {
      const who = _subtreeMatch(nodes, kids, r, participantRe, selfMarkers);
      if (who) return who;
    }
  }
  for (const r of roots) {
    const who = _subtreeName(nodes, kids, r, selfMarkers);
    if (who) return who;
  }
  return null;
}

const TILE_ANCESTORS = 6;
const TILE_MAX_TOKENS = 200;
function tileClasses(norm, parents, kids, i) {
  const out = new Set();
  const take = (j) => { for (const c of norm[j].classes) { if (out.size >= TILE_MAX_TOKENS) return; out.add(c); } };
  take(i);
  let cur = i;
  for (let up = 0; up < TILE_ANCESTORS && parents[cur] >= 0; up++) {
    cur = parents[cur];
    take(cur);
    if (up === 0) { const c = kids[cur]; if (c) for (const k of c) take(k); }
  }
  return [...out];
}

function sampleFromNodes(nodes, cfg = {}) {
  const list = Array.isArray(nodes) ? nodes.filter((n) => n && typeof n === 'object') : [];
  const selfMarkers = cfg.selfMarkers || SELF_MARKERS;
  const classes = classTokens(cfg.speakingClasses || []);
  const speakingRe = compileRegex(cfg.speakingNameRegex);
  const mutedRe = compileRegex(cfg.mutedNameRegex);
  const participantRe = compileRegex(cfg.participantNameRegex);
  const kinds = new Set((cfg.participantKinds || []).map(normalizeKind).filter(Boolean));

  const norm = list.map((n) => ({
    name: _collapse(n.name),
    classes: classTokens(n.classes),
    kind: normalizeKind(n.kind),
    depth: n.depth,
    parent: n.parent,
  }));
  const parents = resolveParents(norm);
  const kids = _childrenIndex(parents);

  const participants = [];
  const speaking = [];
  const muted = [];
  const matched = { byClass: 0, byRegex: 0, unnamed: 0 };
  const anyClasses = norm.some((n) => n.classes.length);
  const tileAt = new Map();
  const noteTile = (who, i) => {
    if (!anyClasses || !who || !who.name) return;
    const key = who.name.toLowerCase();
    let t = tileAt.get(key);
    if (!t) { t = { name: who.name, self: !!who.self, classes: new Set() }; tileAt.set(key, t); }
    if (who.self) t.self = true;
    for (const c of tileClasses(norm, parents, kids, i)) { if (t.classes.size >= TILE_MAX_TOKENS) break; t.classes.add(c); }
  };

  for (let i = 0; i < norm.length; i++) {
    const n = norm[i];
    if (classes.length && hasAnyClass(n.classes, classes)) {
      matched.byClass++;
      const who = _tileName(norm, kids, parents, i, participantRe, selfMarkers);
      if (who && who.name) { speaking.push(who.name); participants.push(who); noteTile(who, i); }
      else matched.unnamed++;
    }
    if (!n.name) continue;
    if (speakingRe) {
      const m = _safeMatch(speakingRe, n.name);
      if (m) {
        matched.byRegex++;
        const who = normalizeName(nameFromMatch(n.name, m), selfMarkers);
        if (who.name) { speaking.push(who.name); participants.push(who); noteTile(who, i); } else matched.unnamed++;
      }
    }
    if (mutedRe) {
      const m = _safeMatch(mutedRe, n.name);
      if (m) {
        matched.byRegex++;
        const who = normalizeName(nameFromMatch(n.name, m), selfMarkers);
        if (who.name) { muted.push(who.name); participants.push(who); noteTile(who, i); } else matched.unnamed++;
      }
    }
    let byPattern = false;
    if (participantRe) {
      const m = _safeMatch(participantRe, n.name);
      if (m) {
        byPattern = true;
        const who = normalizeName(nameFromMatch(n.name, m) || n.name, selfMarkers);
        if (who.name) { participants.push(who); noteTile(who, i); }
      }
    }
    if (!byPattern && kinds.size && kinds.has(n.kind)) {
      const who = normalizeName(n.name, selfMarkers);
      if (who.name && looksLikeName(who.name)) { participants.push(who); noteTile(who, i); }
    }
  }

  const configured = classes.length > 0 || !!speakingRe;
  return {
    participants: dedupeParticipants(participants),
    speaking: configured ? dedupeNames(speaking) : null,
    muted: dedupeNames(muted),
    matched,
    tiles: [...tileAt.values()].map((t) => ({ name: t.name, self: t.self, classes: [...t.classes] })),
  };
}


function _nodesOf(input) {
  const arr = Array.isArray(input) ? input : (input && Array.isArray(input.nodes) ? input.nodes : []);
  return arr.filter((n) => n && typeof n === 'object');
}

function sampleFromUiaNodes(nodes, markers) {
  markers = markers && typeof markers === 'object' ? markers : {};
  const generic = _nodesOf(nodes).map((n) => ({
    name: n.name,
    classes: n.ia2Class || '',
    kind: n.controlType,
    depth: n.depth,
    parent: n.parent,
  }));
  return sampleFromNodes(generic, {
    ...markers,
    participantKinds: markers.participantControlTypes || [],
  });
}

function sampleFromAxNodes(nodes, markers) {
  markers = markers && typeof markers === 'object' ? markers : {};
  const generic = _nodesOf(nodes).map((n) => {
    const value = typeof n.value === 'string' ? n.value : '';
    const name = _collapse(n.title) || _collapse(n.description) || _collapse(value);
    return { name, classes: n.domClasses || [], kind: n.role, depth: n.depth, parent: n.parent };
  });
  return sampleFromNodes(generic, {
    ...markers,
    participantKinds: markers.participantRoles || [],
  });
}

function sampleFromSpeakersJson(json, markers) {
  markers = markers && typeof markers === 'object' ? markers : {};
  if (!json || typeof json !== 'object' || json.error) return null;
  const selfMarkers = markers.selfMarkers || SELF_MARKERS;
  const participants = [];
  for (const p of Array.isArray(json.participants) ? json.participants : []) {
    const raw = typeof p === 'string' ? p : p && p.name;
    const via = p && typeof p === 'object' ? p.via : 'regex';
    const who = normalizeName(raw, selfMarkers);
    if (!who.name) continue;
    if (via === 'list' && !looksLikeName(who.name)) continue;
    participants.push(who);
  }
  const speakingRaw = Array.isArray(json.speaking) ? json.speaking : null;
  const speaking = speakingRaw ? speakingRaw.map((n) => normalizeName(n, selfMarkers)) : null;
  const muted = (Array.isArray(json.muted) ? json.muted : []).map((n) => normalizeName(n, selfMarkers));
  for (const who of [...(speaking || []), ...muted]) if (who.name) participants.push(who);
  const m = json.matched && typeof json.matched === 'object' ? json.matched : {};
  return {
    participants: dedupeParticipants(participants),
    speaking: speaking ? dedupeNames(speaking.map((w) => w.name)) : null,
    muted: dedupeNames(muted.map((w) => w.name)),
    matched: { byClass: m.byClass | 0, byRegex: m.byRegex | 0, unnamed: m.unnamed | 0 },
    tiles: tilesFromJson(json.tiles, selfMarkers),
  };
}

function tilesFromJson(raw, selfMarkers) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const t of raw) {
    if (!t || typeof t !== 'object') continue;
    const who = normalizeName(t.name, selfMarkers);
    if (!who.name) continue;
    const classes = classTokens(t.classes).slice(0, TILE_MAX_TOKENS);
    out.push({ name: who.name, self: !!(t.self || who.self), classes });
  }
  return out;
}

module.exports = {
  normalizeName,
  collapseRepeatedName,
  looksLikeName,
  dedupeParticipants,
  dedupeNames,
  compileRegex,
  nameFromMatch,
  classTokens,
  hasAnyClass,
  isControlKind,
  normalizeKind,
  resolveParents,
  sampleFromNodes,
  sampleFromUiaNodes,
  sampleFromAxNodes,
  sampleFromSpeakersJson,
  tilesFromJson,
  tileClasses,
  TAG_RE,
};
