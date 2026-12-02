'use strict';


const MENU_IDS = Object.freeze({
  CUT: 'cut',
  COPY: 'copy',
  PASTE: 'paste',
  SELECT_ALL: 'selectAll',
  PRESET: 'preset',
  ADD_TO_DICTIONARY: 'addToDictionary',
  ASK: 'ask',
});

const PRESET_FLAT_MAX = 4;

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

function truncateForLabel(text, max = LABEL_MAX) {
  const t = String(text == null ? '' : text).trim().replace(/\s+/g, ' ');
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function buildContextMenuTemplate({ selectionText = '', isEditable = false, editFlags = {}, presets = [] } = {}) {
  const selection = String(selectionText == null ? '' : selectionText);
  const hasSelection = selection.trim().length > 0;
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
