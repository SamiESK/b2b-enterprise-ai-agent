export const S = {
  IDLE:'idle', LISTENING:'listening', TRANSCRIBED:'transcribed',
  THINKING:'thinking', DONE:'done', ERROR:'error'
};
export const STATE_LABELS = {
  idle:'Ready', listening:'Listening', transcribed:'Captured',
  thinking:'Thinking', done:'Done', error:'Error'
};

export let viewMode = 'collapsed';
export function setViewModeValue(v) { viewMode = v; }

export let cur = S.IDLE;
export let streamText = '';
export let isProc = false;
export let fadeTimer = null;
export let fadingNow = false;
export let conversation = [];
export let originalScreenContext = '';
export let activeImportedId = null;
export let activeImportedTitle = '';
export let activeImportedSource = '';
export let activeConversationId = null;

export function setCur(v) { cur = v; }
export function setStreamText(v) { streamText = v; }
export function appendStreamText(v) { streamText += v; }
export function setIsProc(v) { isProc = v; }
export function setFadeTimer(v) { fadeTimer = v; }
export function setFadingNow(v) { fadingNow = v; }
export function setConversation(v) { conversation = v; }
export function setOriginalScreenContext(v) { originalScreenContext = v; window._qm_originalScreenContext = v; }
export function setActiveImportedId(v) { activeImportedId = v; }
export function setActiveImportedTitle(v) { activeImportedTitle = v; }
export function setActiveImportedSource(v) { activeImportedSource = v; }
export function setActiveConversationId(v) { activeConversationId = v; }

export const DEFAULT_SETTINGS = {
  autoDismiss:    true,
  dismissDelay:   5,
  autoReplace:    false,
  autoCopy:       false,
  alwaysShow:     false,
  opacity:        96,
  stripHotkey:    '',
  preferredModel: 'auto',
  aiVoiceMode:    false,
};

export let CFG = { ...DEFAULT_SETTINGS };
export function setCFG(v) { CFG = v; }

export function applySettings(settings) {
  CFG = { ...DEFAULT_SETTINGS, ...settings };
}

export function getFadeMs() { return CFG.dismissDelay * 1000; }

export function applyOpacity(_pct) {
}

export function rebuildChips() {}

const _MODEL_LABELS = {
  'auto':        'Generating',
  'claude-opus': 'Using Claude Opus 5.5',
  'gpt':         'Using GPT-6.1 Terra',
  'gemini':      'Using Gemini 3.8 Flash',
};
export function modelDisplayLabel() {
  try { const b = window.qmBrand && window.qmBrand.get(); if (b && b.enterprise) return _MODEL_LABELS.auto + '\u2026'; } catch { }
  return (_MODEL_LABELS[CFG.preferredModel] || _MODEL_LABELS.auto) + '\u2026';
}

let _resolvedModel = null;
export function setResolvedModel(name) { _resolvedModel = name; }
export function getResolvedModel()     { return _resolvedModel; }
export function clearResolvedModel()   { _resolvedModel = null; }

let _statusLabel = null;
export function setStatusLabel(label) { _statusLabel = label; }
export function getStatusLabel()      { return _statusLabel; }
export function clearStatusLabel()    { _statusLabel = null; }

export { applyVoiceEdits, cleanDisfluencies, capitalizeFirst } from '../shared/voice-text.js';
