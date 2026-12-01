'use strict';

/**
 * speakerMarkers.js — WHAT the speaker drivers look for, as configuration.
 *
 * ── WHY THIS IS CONFIGURATION AND NOT CODE ──────────────────────────────────
 * The speaker drivers (lib/speakerDrivers/) poll a meeting app's UI about once
 * a second and report who is on the call and who is speaking, so diarized
 * "Speaker N" labels can be attached to real names. The thing that says
 * "this tile is the active speaker" is app-specific and version-specific: on
 * Zoom's modern client the meeting UI is embedded Chromium, and the marker is
 * a HASHED CSS class on the active-speaker tile (Chromium exposes an element's
 * HTML `class` through IAccessible2 object attributes on Windows and through
 * the AXDOMClassList attribute on macOS). Those hashes change with releases;
 * Google Meet's DOM changes without notice. Anything hardcoded here would be a
 * guess that rots.
 *
 * So nothing app-specific is asserted as fact. Every entry below is either
 *   · a safe HEURISTIC (a window title, a control type, a "looks like a person's
 *     name" shape) that lets the driver run and at least list participants, or
 *   · EMPTY / null, marked `TODO discover`, to be filled from a live call with
 *     the driver's dump() and a diff between "X is speaking" and "nobody is".
 *
 * Discovered values go in a JSON file next to the app's other user data:
 *   <userData>/speaker-markers.json      (MARKERS_FILENAME)
 * It is deep-merged over DEFAULT_MARKERS per app/platform: objects merge,
 * arrays and scalars replace, `null` clears a default. A malformed file is
 * logged once and ignored — a bad override must never take the feature down.
 *
 * ── SHAPE ───────────────────────────────────────────────────────────────────
 *   { zoom:  { win, mac },     // Zoom desktop client
 *     teams: { win, mac },     // Microsoft Teams (new = WebView2, classic = Electron)
 *     slack: { win, mac },     // Slack huddles (Electron)
 *     meet:  { win, mac } }    // Google Meet: the browser window, via UIA (win)
 *                              //              and the Accessibility API (mac)
 *
 * One key per app, two per platform, because the WALK is shared: Zoom, Teams,
 * Slack and a browser all host the call in embedded Chromium, so the same
 * UIA/IAccessible2 reader (nativeWin.js) and the same AX reader (nativeMac.js)
 * serve them; only the markers and the target process differ. WHICH process
 * and window a driver reads is not here — that is lib/speakerDrivers/targets.js.
 * `windowTitleRegex` (win + mac) and `processNames` (mac) are OVERRIDES for a
 * localised title or a renamed executable and default to unset; the target
 * table's in-call predicate and process list apply otherwise.
 *
 * Regexes are stored as STRING SOURCES (JSON has no RegExp) and compiled
 * case-insensitively by whoever uses them: the C# helper on Windows, the
 * parser on macOS. Keep them dialect-neutral (no lookbehind, no named groups):
 * the same string is fed to .NET's Regex and to JavaScript's. A regex with a
 * capture group names the participant with group 1; without one, the matched
 * text is removed from the accessible name and the remainder is the name.
 */

const fs = require('fs');
const path = require('path');

const MARKERS_FILENAME = 'speaker-markers.json';

// Suffix words that mean "this entry is the user": "(Me)", "(You)", "(Host, me)".
// Consulted by the name normaliser; a self tag sets `self: true` on the participant.
// The SAME list serves every app: Zoom writes "(Me)" / "(Host, me)", Teams and
// Slack write "(You)" / "(you)", Meet names the self tile "You" — all covered.
// Which spelling each app actually uses is confirmed in discovery, never
// assumed; an unlisted one ("(moi)") goes in the per-app `selfMarkers`.
const SELF_MARKERS = ['me', 'you', 'myself'];

/**
 * The markers shape for a Chromium-hosted meeting window read through UIA /
 * IAccessible2 on Windows (nativeWin.js). Every app-specific value starts as
 * `TODO discover` — empty class list, null regexes — and the heuristic that
 * lets the driver at least list participants is the control type. `extra`
 * overrides per app.
 */
function nativeWinDefaults(extra = {}) {
  return {
    // Override only: the in-call title test defaults to meetingCapture.js's
    // isInCallTitle for the app (see targets.js). Set for a localised title.
    windowTitleRegex: null,
    // TODO discover: hashed CSS class(es) of the ACTIVE-SPEAKER tile, read via
    // IAccessible2 `class:` (e.g. Wispr's dump showed "kssMZb" for one Zoom
    // build). Empty = class matching off; the driver then walks UIA only.
    speakingClasses: [],
    // TODO discover: an accessible-name pattern that means "is speaking",
    // e.g. '^(.+?)[,:]? is (?:speaking|talking)$'. null = not used.
    speakingNameRegex: null,
    // TODO discover: an accessible-name pattern that means "muted",
    // e.g. '^(.+?),.*\\b(?:audio )?muted\\b'. null = not used.
    mutedNameRegex: null,
    // TODO discover: a pattern that identifies a participant entry by its
    // accessible name. null = fall back to the control-type heuristic below.
    participantNameRegex: null,
    // Heuristic: list items (a participants/people panel, the gallery) whose
    // Name has the shape of a person's/room's name count as participants.
    participantControlTypes: ['ListItem'],
    selfMarkers: SELF_MARKERS,
    // Walk bounds. A tick must stay well under a second: the helper walks
    // breadth-first and stops at whichever bound trips first.
    maxNodes: 1500,
    maxDepth: 12,
    intervalMs: 800,   // speakers-watch tick
    budgetMs: 600,     // per-walk time budget inside the helper
    staleMs: 4000,     // a watch sample older than this is "nothing readable"
    ...extra,
  };
}

/**
 * The markers shape for a Chromium-hosted meeting window read through the
 * Accessibility API on macOS (nativeMac.js). Same discipline as above.
 */
function nativeMacDefaults(extra = {}) {
  return {
    // Override only: `pgrep -x` names; the target table's list applies otherwise.
    processNames: null,
    // Override only: the in-call title test (see windowTitleRegex above).
    windowTitleRegex: null,
    // TODO discover: AXDOMClassList entries on the active-speaker tile.
    speakingClasses: [],
    speakingNameRegex: null,   // TODO discover — matched against AXTitle/AXDescription/AXValue
    mutedNameRegex: null,      // TODO discover
    participantNameRegex: null, // TODO discover
    // Heuristic: table/outline rows and cells with a name-shaped title.
    participantRoles: ['AXRow', 'AXCell'],
    selfMarkers: SELF_MARKERS,
    // Chromium-based views expose their content to the AX tree only after a
    // client asks (AXManualAccessibility) — the same switch macCapture.js
    // flips for Chrome. Harmless on a native window.
    enableManualAccessibility: true,
    maxNodes: 1500,
    maxDepth: 14,
    budgetMs: 700,
    ...extra,
  };
}

const DEFAULT_MARKERS = {
  zoom: {
    // Zoom: "(Me)" / "(Host, me)" on the user's own entry; tiles carry the
    // name; the participants panel is a list. Everything else: TODO discover.
    win: nativeWinDefaults(),
    mac: nativeMacDefaults(),
  },
  teams: {
    // Microsoft Teams — new Teams is WebView2 (Chromium), classic is Electron;
    // both expose the same tree. Teams marks external attendees "(Guest)"
    // (a role tag the normaliser already strips) and the user's own roster
    // entry with a self suffix; which spelling ("(You)") is TODO confirm in
    // discovery. Speaking indicator, muted state, roster control type: TODO
    // discover — the ListItem heuristic is a starting point only.
    win: nativeWinDefaults(),
    mac: nativeMacDefaults(),
  },
  slack: {
    // Slack huddles — Electron. Slack lower-cases its self suffix ("(you)");
    // the shared self list is case-insensitive. The huddle window's tree
    // shape, speaking indicator and muted state: TODO discover.
    win: nativeWinDefaults(),
    mac: nativeMacDefaults(),
  },
  meet: {
    // Google Meet on Windows: the BROWSER window whose title carries the
    // meeting code, read through UIA like the apps above. A page tree is far
    // larger than an app window's:
    // 2500 nodes keeps a breadth-first walk under budget while covering the
    // tile grid and the people panel; 20 levels reaches the tiles (Chromium
    // puts the document 4–6 levels under the window, Meet's markup nests
    // another ~12) without descending into chat/caption subtrees; 700 ms fits
    // inside the 800 ms watch tick. nativeWin.js applies the same floor when
    // these are unset. The DOM selectors of the mac entry do not apply here
    // (UIA sees roles and names, not CSS).
    //
    // WHO IS ON THE CALL. With no rule here a real call read 326 times found
    // nobody: Meet's tiles are not list items, so the ListItem heuristic only
    // ever saw the People panel, and only while it was open. Each tile carries
    // a button labelled "More options for <display name>" (Meet's per-person
    // menu), so that label names the people shown; the People panel's rows
    // (list items named after each person) still count too. The user's OWN
    // tile reads their display name, not "You", which the speaker driver marks
    // as self from the signed-in account's name. English only: a localised
    // Meet needs an override in speaker-markers.json. A shared screen's tile
    // may say "<name>'s presentation"; that is the presenter, not a newcomer.
    // The speaking indicator is discovered on the machine (speakerDiscovery.js).
    win: nativeWinDefaults({
      maxNodes: 2500, maxDepth: 20, budgetMs: 700,
      participantNameRegex: "^More options for (.+?)(?:['’]s presentation)?$",
    }),
    //
    // Google Meet on macOS: the same page, read through the Accessibility API
    // (nativeMac.js) — Chromium shows the Mac the tree it shows UI Automation
    // on Windows, and WebKit (Safari) labels the same buttons — so the same
    // rule names the people, from each tile's "More options for <name>"
    // button. The speaking class comes from AXDOMClassList, discovered on the
    // machine like Windows'. It replaced a page script run through the
    // browser's AppleScript, which needed "Allow JavaScript from Apple Events"
    // (ADR 0012 addendum, 2026-10-29); a speaking class that script discovered
    // is an HTML class all the same, and still applies. Bounds: a page is
    // deeper than an app window and every element is a round trip to the
    // browser (one request each, axCore.js): 3000 elements, 28 levels below
    // the page, 1.5 s — on the walker's own thread, never the app's.
    mac: nativeMacDefaults({
      maxNodes: 3000, maxDepth: 28, budgetMs: 1500,
      participantNameRegex: "^More options for (.+?)(?:['’]s presentation)?$",
    }),
  },
};

const _isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Structured clone for plain JSON-ish data (no functions, no cycles). */
function _clone(v) {
  if (Array.isArray(v)) return v.map(_clone);
  if (_isPlainObject(v)) {
    const out = {};
    for (const k of Object.keys(v)) out[k] = _clone(v[k]);
    return out;
  }
  return v;
}

/**
 * Deep-merge `override` into a CLONE of `base`. Objects merge key by key;
 * arrays and scalars from the override replace the default; `null` clears.
 * Unknown keys are kept, so a newer file still works with an older build.
 */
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

// Files already reported as malformed — each is warned about ONCE per process,
// since loadMarkers can be called at every meeting start.
const _warned = new Set();

/**
 * DEFAULT_MARKERS merged with <userDataDir>/speaker-markers.json, if present.
 * Never throws; with no directory (or no file) the defaults come back as-is.
 * @param {{userDataDir?: string}} [opts]
 */
function loadMarkers({ userDataDir } = {}) {
  const base = _clone(DEFAULT_MARKERS);
  if (!userDataDir || typeof userDataDir !== 'string') return base;
  const file = path.join(userDataDir, MARKERS_FILENAME);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return base; }   // absent = normal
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

/**
 * Write a per-machine override into <userDataDir>/speaker-markers.json:
 * `{ [key]: { [platform]: patch } }` deep-merged over whatever the file holds,
 * so a discovered speaking class (speakerDiscovery.js) survives to the next
 * meeting and a user's hand-set values are kept. Never throws; returns the
 * file path, or null when nothing could be written.
 */
function saveMarkerOverride({ userDataDir, key, platform, patch } = {}) {
  if (!userDataDir || typeof userDataDir !== 'string' || !key || !platform || !_isPlainObject(patch)) return null;
  const file = path.join(userDataDir, MARKERS_FILENAME);
  let current = {};
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (_isPlainObject(parsed)) current = parsed;
  } catch { /* absent or malformed: start clean, the load path already warned */ }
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
