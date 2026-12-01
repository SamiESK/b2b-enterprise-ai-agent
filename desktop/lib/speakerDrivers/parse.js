'use strict';

/**
 * parse.js — turn RAW UI snapshots into speaker observation samples. Pure.
 *
 * Every driver (lib/speakerDrivers/) ends in one of these functions: the
 * Windows helper's node list or compact sample, or the macOS AX walk (an app
 * window, or a browser's Meet page). Nothing here touches a process, a socket or the filesystem, so
 * all the matching rules — what counts as a participant, which accessible
 * name means "speaking", how "Sami Eskirjeh (Host, me)" becomes a name plus a
 * self flag — are unit-tested against fixtures instead of against a live
 * meeting app. The rules are app-neutral: Zoom, Teams, Slack and Meet all
 * host their call UI in Chromium and arrive here as the same generic nodes;
 * what differs per app is the markers object each driver passes in (and its
 * `selfMarkers`, the suffixes that app uses for the user's own entry).
 *
 * A Sample is:
 *   { participants: [{ name, self? }], speaking: string[] | null, muted: string[],
 *     matched: { byClass, byRegex, unnamed } }
 *
 * `speaking: null` means the INDICATOR IS NOT CONFIGURED for this target: no
 * class marker and no speaking regex in the markers, so silence and "we can't
 * tell" would be indistinguishable. `[]` means the markers are configured and
 * nothing matched this tick. (The driver wrapper in index.js downgrades `[]` to
 * null until a marker has matched at least once in the meeting — an untested
 * marker that never fires is not evidence of silence.)
 *
 * Nodes are the generic shape { name, classes: string[], kind, depth, parent };
 * the per-source adapters below map UIA / IAccessible2 / AX nodes onto it.
 */

const { SELF_MARKERS } = require('../speakerMarkers');

// ── Names ────────────────────────────────────────────────────────────────────

// Suffix tags meeting apps append to a display name in lists and tiles: role
// (Zoom "Host"/"Co-host", Teams "Organizer"/"Presenter"/"Guest"), self,
// sharing and audio/video state. Stripped from the END of a name only,
// repeatedly, in either "(Host, me)" or ", muted" form. Anything not on this
// list stays — "Ana (Sales)" keeps its parenthetical. Self suffixes come from
// the per-app `selfMarkers` list (speakerMarkers.js), not from here.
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
// A configured self marker is a tag by definition (a localised "(moi)" must
// come off the name just like "(me)"), so the two lists are consulted together.
function _isTag(part, selfMarkers) { return TAG_RE.test(_collapse(part)) || _isSelfTag(part, selfMarkers); }

/**
 * "Ibrahim Al-Esawy Ibrahim Al-Esawy" → "Ibrahim Al-Esawy".
 *
 * A meeting window can show a name twice in one place (Meet puts it on the
 * tile and again in the tile's text for screen readers), and a reader that
 * takes the place's whole text gets the name said twice. That went into a
 * transcript, a participant list and a voice profile. Also caught: the two
 * copies run together with no space between.
 *
 * Only a name of TWO OR MORE words is collapsed. "Mohamed Mohamed" can be a
 * person's real name; "Ibrahim Al-Esawy Ibrahim Al-Esawy" cannot.
 */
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

/**
 * "Sami Eskirjeh (Host, me), Computer audio muted" → { name: 'Sami Eskirjeh', self: true }
 *
 * Trims, collapses whitespace, then peels known tags off the end: a trailing
 * parenthetical whose every comma-separated part is a known tag, or a trailing
 * ", tag" / " - tag" / " | tag". Repeats until nothing changes. A self tag
 * anywhere among the stripped parts sets `self`. A name said twice is said
 * once (collapseRepeatedName).
 */
function normalizeName(raw, selfMarkers) {
  let s = _collapse(raw);
  let self = false;
  for (let guard = 0; guard < 8 && s; guard++) {
    let changed = false;
    // Trailing parenthetical made only of tags: "(Host, me)", "(You)".
    const paren = /\s*\(([^()]*)\)\s*$/.exec(s);
    if (paren) {
      const parts = paren[1].split(/\s*[,;&/]\s*|\s+and\s+/i).filter(Boolean);
      if (parts.length && parts.every((p) => _isTag(p, selfMarkers))) {
        if (parts.some((p) => _isSelfTag(p, selfMarkers))) self = true;
        s = s.slice(0, paren.index).trim();
        changed = true;
      }
    }
    // Trailing ", tag" / " - tag" / " | tag" / " · tag".
    const tail = /\s*(?:,|\||·|•|\s[-‐-―]\s)\s*([^,|·•]+?)\s*$/.exec(s);
    if (!changed && tail && _isTag(tail[1], selfMarkers)) {
      if (_isSelfTag(tail[1], selfMarkers)) self = true;
      s = s.slice(0, tail.index).trim();
      changed = true;
    }
    if (!changed) break;
  }
  s = collapseRepeatedName(s);
  // A name that was ONLY a self tag ("Me", "(You)") is the user with no name.
  if (s && _isSelfTag(s, selfMarkers)) { self = true; s = ''; }
  return { name: s, self };
}

// Does a normalised name have the shape of a person's or a room's name? Used
// only by the CONTROL-TYPE heuristic (UIA ListItem / AX row-and-cell entries
// of whatever roster panel the app draws), where a button label or a
// timestamp would otherwise pass as a participant. At least
// one letter; letters, marks, digits, apostrophes, dots, hyphens and spaces;
// an optional trailing parenthetical; at most six words.
const NAME_SHAPE = /^(?=.*\p{L})[\p{L}\p{M}\p{N}'’.\- ]{1,80}(?:\s*\([^()]{1,40}\))?$/u;
function looksLikeName(name) {
  const n = _collapse(name);
  if (n.length < 2 || n.length > 80) return false;
  if (!NAME_SHAPE.test(n)) return false;
  return n.split(' ').length <= 6;
}

/** Order-preserving, case-insensitive dedupe of [{name, self}]; `self` sticks. */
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

/** Order-preserving, case-insensitive dedupe of a name list. */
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

// ── Regex sources ────────────────────────────────────────────────────────────

/**
 * Compile a marker regex SOURCE (string) case-insensitively. Unicode mode
 * first (so `\p{L}` works), plain mode if the source is not u-clean, null if
 * it is not a regex at all — a bad override disables one rule, never the tick.
 */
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

/**
 * The participant a matched accessible name refers to: capture group 1 when
 * the regex has one, else the name with the matched text removed.
 */
function nameFromMatch(name, m) {
  if (!m) return '';
  if (m.length > 1 && m[1] !== undefined) return _collapse(m[1]);
  return _collapse(name.slice(0, m.index) + ' ' + name.slice(m.index + m[0].length));
}

// ── Class tokens ─────────────────────────────────────────────────────────────

function classTokens(v) {
  if (Array.isArray(v)) return v.map((c) => _collapse(c)).filter(Boolean);
  return _collapse(v).split(' ').filter(Boolean);
}

function hasAnyClass(tokens, wanted) {
  if (!tokens || !tokens.length || !wanted || !wanted.length) return false;
  return wanted.some((w) => tokens.includes(w));
}

// ── Generic node matching ────────────────────────────────────────────────────

/**
 * Parent links for a node list. The helpers emit `parent` indices (breadth-
 * first order); a list that lacks them (a hand-written fixture, an older dump)
 * gets them inferred from `depth` assuming pre-order, which is what a
 * depth-first dump would produce.
 */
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

// Kinds whose accessible name is a CONTROL LABEL, not a participant: the
// "Mute" button inside a tile must never be read as the tile's name. Compared
// after `normalizeKind` (lower-case, no spaces, no AX prefix) so UIA
// "Button", MSAA "push button" and AX "AXButton" all land here. Note MSAA's
// "text" is STATIC text (ROLE_SYSTEM_STATICTEXT) and stays readable; its
// editable role reads "editable text". The C# helper keeps the same list.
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

// The participant a subtree names, or null. The ROOT's own name always counts
// (a tile that is itself a button named after its participant); below it,
// control labels are skipped. The first name with a person-name shape;
// otherwise the first name at all. Breadth-first, bounded.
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

// The participant a subtree names by the participant regex, or null when
// nothing matches (a match that names only the user — "You" — comes back with
// an empty name). Every name is tried, control labels included: the regex is
// explicit, and Meet names a tile only on its button ("More options for Dana
// Ruiz").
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

// Whose tile a speaking marker is on. The marker sits on the tile, on the
// name, or on an indicator beside the name: the node's own subtree first, then
// its parent's. A participant regex match in either decides (the tile's own
// label; a match naming only "You" leaves it unnamed rather than reaching for
// a neighbour's); with no match, the name-shaped text, as with no regex at
// all, so a marker found on a people-panel row ("Dana Ruiz") is still named.
// The C# helper's TileName does the same.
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

// The class tokens ON AND AROUND a node: itself, its ancestors up to
// TILE_ANCESTORS levels (the highlight is usually on the tile container a few
// levels up), and the direct children of its IMMEDIATE parent only (a speaking
// badge beside the name). Not the children of higher ancestors: the grid's
// children are the OTHER tiles, and John's highlight must not land in Martin's
// tile. This is a participant's TILE as far as the discovery of the speaking
// indicator is concerned (lib/speakerDiscovery.js): the token that comes and
// goes in step with that person's voice is in here.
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

/**
 * Match a generic node list against a marker set.
 *
 * @param {Array<{name:string, classes?:string[], kind?:string, depth?:number, parent?:number}>} nodes
 * @param {object} cfg  a per-target markers object (see speakerMarkers.js):
 *   speakingClasses, speakingNameRegex, mutedNameRegex, participantNameRegex,
 *   participantKinds (control types / AX roles for the heuristic), selfMarkers
 *   (that app's self suffixes; SELF_MARKERS when the app sets none)
 */
function sampleFromNodes(nodes, cfg = {}) {
  const list = Array.isArray(nodes) ? nodes.filter((n) => n && typeof n === 'object') : [];
  const selfMarkers = cfg.selfMarkers || SELF_MARKERS;
  const classes = classTokens(cfg.speakingClasses || []);
  const speakingRe = compileRegex(cfg.speakingNameRegex);
  const mutedRe = compileRegex(cfg.mutedNameRegex);
  const participantRe = compileRegex(cfg.participantNameRegex);
  // Kinds compare after normalizeKind on BOTH sides: the markers say "ListItem"
  // (UIA), the MSAA walk says "list item", AX says "AXRow" for "Row".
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
  const tileAt = new Map();   // name (lower) → { name, self, classes:Set }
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
    // BOTH, not one or the other. A participant pattern finds the people the
    // call shows as tiles (Meet: "More options for Dana Ruiz"); the list-item
    // heuristic finds the ones a people panel lists. When the pattern switched
    // the heuristic off, opening Meet's People panel added nobody. A node the
    // pattern matched is not read a second time as a list item.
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
    // Per participant, the class tokens on and around their name — what the
    // speaking-indicator discovery correlates against the audio. Empty when
    // the source carries no classes (a UIA-only walk).
    tiles: [...tileAt.values()].map((t) => ({ name: t.name, self: t.self, classes: [...t.classes] })),
  };
}

// ── Source adapters ──────────────────────────────────────────────────────────

/** Accept a bare node array or the helper's `{ nodes: [...] }` envelope; only objects survive. */
function _nodesOf(input) {
  const arr = Array.isArray(input) ? input : (input && Array.isArray(input.nodes) ? input.nodes : []);
  return arr.filter((n) => n && typeof n === 'object');
}

/**
 * Windows: nodes from `QuickMindUIA.exe ax-dump` — UIA nodes
 * { name, className, automationId, controlType, depth, parent } and IAccessible2
 * nodes { name, controlType (MSAA role), ia2Class, depth, parent }. Either kind
 * may carry `ia2Class` (the HTML class attribute); UIA nodes usually do not.
 */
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

/**
 * macOS: nodes from the AX walk — { role, roleDescription?, title,
 * description, value, domClasses, depth, parent }. The name is the first
 * non-empty of title / description / string value; AXDOMClassList supplies the
 * class tokens for Chromium- and WebKit-hosted content.
 */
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

/**
 * Windows: the compact line the helper's `speakers` / `speakers-watch`
 * commands emit — names already picked by the helper from the markers' regexes
 * and classes:
 *   { participants: [{ name, via: 'list'|'regex' }], speaking: [names]|null,
 *     muted: [names], matched: { byClass, byRegex, unnamed } }
 * `via: 'list'` names came from the control-type heuristic and must still pass
 * the name-shape test; the rest were named by an explicit marker.
 */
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

/** `[{ name, self?, classes: string[] | 'a b c' }]` from the Windows helper,
 *  names normalised the same way as the participants. */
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
