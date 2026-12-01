'use strict';

/**
 * contextMenu.js — what the right-click menu CONTAINS, as data.
 *
 * Right-click did nothing anywhere in the app: the only menus were the tray's
 * and the macOS application menu. This module decides the items for a
 * right-click inside the overlay or the expanded strip, and nothing else — no
 * Electron, no click handlers, no window. Each actionable item carries an `id`
 * (and a `presetId` for the QuickDot rows); windowManager's `attachContextMenu`
 * maps ids to what actually happens. That split is what lets this file be
 * unit-tested from vitest, where `require('electron')` is not available.
 *
 * The inputs are the fields Electron's `context-menu` event already hands us:
 * `selectionText`, `isEditable` and `editFlags`. Deliberately NOT a DOM
 * selection read in the renderer — the overlay's <textarea> and the strip's
 * <div contenteditable> report the same shape through the event, so one rule
 * covers both windows and cannot drift between them.
 */

const MENU_IDS = Object.freeze({
  CUT: 'cut',
  COPY: 'copy',
  PASTE: 'paste',
  SELECT_ALL: 'selectAll',
  PRESET: 'preset',
  ADD_TO_DICTIONARY: 'addToDictionary',
  ASK: 'ask',
});

// Above this many presets the flat list stops reading as a menu and starts
// reading as a wall; they move under one "QuickDot" submenu.
const PRESET_FLAT_MAX = 4;

// A dictionary entry is a word or a short term ("QuickMind", "Jira Cloud"),
// never a paragraph. Offering "Add to Dictionary" on a highlighted sentence
// would file the sentence — so the row only appears for something word-shaped.
const DICTIONARY_MAX_CHARS = 48;
const DICTIONARY_MAX_WORDS = 4;

const LABEL_MAX = 28;

function canAddToDictionary(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t) return false;
  if (/[\r\n]/.test(t)) return false;
  if (t.length > DICTIONARY_MAX_CHARS) return false;
  return t.split(/\s+/).length <= DICTIONARY_MAX_WORDS;
}

/** "Add “Kubernetes” to Dictionary" — the word, quoted, clipped so a long term cannot stretch the menu. */
function truncateForLabel(text, max = LABEL_MAX) {
  const t = String(text == null ? '' : text).trim().replace(/\s+/g, ' ');
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * Build the menu template.
 *
 * @param {object} p
 * @param {string} [p.selectionText]  what is highlighted (may be empty)
 * @param {boolean} [p.isEditable]    the right-clicked node accepts text
 * @param {object} [p.editFlags]      Electron's { canCut, canCopy, canPaste, canSelectAll, … }
 * @param {Array}  [p.presets]        the user's QuickDot prompts ({ id, name })
 * @returns {Array} plain template items; EMPTY when there is nothing to show,
 *          which callers must treat as "do not pop a menu".
 */
function buildContextMenuTemplate({ selectionText = '', isEditable = false, editFlags = {}, presets = [] } = {}) {
  const selection = String(selectionText == null ? '' : selectionText);
  const hasSelection = selection.trim().length > 0;
  // Flags default TRUE when Electron did not say otherwise — an item that is
  // wrongly enabled is a no-op click, an item that is wrongly disabled is a
  // feature the user cannot reach.
  const flag = (k) => editFlags[k] !== false;

  const items = [];

  if (isEditable) {
    items.push(
      { id: MENU_IDS.CUT,        label: 'Cut',        accelerator: 'CommandOrControl+X', enabled: flag('canCut') },
      { id: MENU_IDS.COPY,       label: 'Copy',       accelerator: 'CommandOrControl+C', enabled: flag('canCopy') },
      { id: MENU_IDS.PASTE,      label: 'Paste',      accelerator: 'CommandOrControl+V', enabled: flag('canPaste') },
      { id: MENU_IDS.SELECT_ALL, label: 'Select All', accelerator: 'CommandOrControl+A', enabled: flag('canSelectAll') },
    );
  } else if (hasSelection) {
    items.push({ id: MENU_IDS.COPY, label: 'Copy', accelerator: 'CommandOrControl+C', enabled: flag('canCopy') });
  }

  // Nothing highlighted → the QuickMind actions have nothing to act on. On a
  // non-editable target that also means no menu at all (the caller checks
  // `length`), rather than an empty frame.
  if (!hasSelection) return items;

  items.push({ type: 'separator' });

  const presetItems = (Array.isArray(presets) ? presets : [])
    .filter((p) => p && p.id != null && String(p.name || '').trim())
    .map((p) => ({ id: MENU_IDS.PRESET, presetId: p.id, label: String(p.name).trim() }));
  if (presetItems.length > 0) {
    if (presetItems.length <= PRESET_FLAT_MAX) items.push(...presetItems);
    else items.push({ label: require('./brand').text('QuickDot'), submenu: presetItems });
    items.push({ type: 'separator' });
  }

  if (canAddToDictionary(selection)) {
    items.push({ id: MENU_IDS.ADD_TO_DICTIONARY, label: `Add “${truncateForLabel(selection)}” to Dictionary` });
  }
  items.push({ id: MENU_IDS.ASK, label: require('./brand').text('Ask QuickMind') });

  return items;
}

module.exports = {
  buildContextMenuTemplate,
  canAddToDictionary,
  truncateForLabel,
  MENU_IDS,
  PRESET_FLAT_MAX,
  DICTIONARY_MAX_CHARS,
  DICTIONARY_MAX_WORDS,
};
