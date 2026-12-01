/* ══ STRIP STATE ══ */
export const S = {
  IDLE:'idle', LISTENING:'listening', TRANSCRIBED:'transcribed',
  THINKING:'thinking', DONE:'done', ERROR:'error'
};
export const STATE_LABELS = {
  idle:'Ready', listening:'Listening', transcribed:'Captured',
  thinking:'Thinking', done:'Done', error:'Error'
};

// ── Window-level view mode ──────────────────────────────────────────────────
// Orthogonal to the S.* command state machine below: viewMode tracks whether
// the single unified window is showing the collapsed pill capsule or the
// expanded strip UI. Driven by the main process (windowManager.js
// expandStrip/collapseStrip) via the 'strip-morph' IPC phases; applied to the
// DOM by setViewMode() in state-machine.js — this file only holds the value.
export let viewMode = 'collapsed'; // 'collapsed' | 'expanded'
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
  alwaysShow:     false,   // matches STRIP_DEFAULTS (lib/windowManager.js); true blocked auto-dismiss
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
  // Window-level opacity is set by main.js via setOpacity().
  // CSS background colors come entirely from [data-theme] CSS variables.
}

export function rebuildChips() {}

// One per choice in the dropdown (mini-strip.html; server/config.js
// MODEL_PICKS). Anything else is a pick main has not mapped yet, which the
// server runs on Auto, so it reads as Auto's.
const _MODEL_LABELS = {
  'auto':        'Generating',
  'claude-opus': 'Using Claude Opus 5.5',
  'gpt':         'Using GPT-6.1 Terra',
  'gemini':      'Using Gemini 3.8 Flash',
};
export function modelDisplayLabel() {
  // A company's app (ADR 0037) runs on Auto and names no model, whatever pick
  // an earlier version stored.
  try { const b = window.qmBrand && window.qmBrand.get(); if (b && b.enterprise) return _MODEL_LABELS.auto + '\u2026'; } catch { /* QuickMind's app */ }
  return (_MODEL_LABELS[CFG.preferredModel] || _MODEL_LABELS.auto) + '\u2026';
}

// Resolved model name reported by the server for the current request
let _resolvedModel = null;
export function setResolvedModel(name) { _resolvedModel = name; }
export function getResolvedModel()     { return _resolvedModel; }
export function clearResolvedModel()   { _resolvedModel = null; }

// Live phase narration reported by the server ("Reading your file…", "Looking at
// your screen…", "Searching the web…"). Drives the processing-indicator label so
// the user sees every step of the work, not just "Thinking".
let _statusLabel = null;
export function setStatusLabel(label) { _statusLabel = label; }
export function getStatusLabel()      { return _statusLabel; }
export function clearStatusLabel()    { _statusLabel = null; }

/* The spoken-correction and disfluency transforms now live in
 * ../shared/voice-text.js — the overlay chat's mic needs exactly the same
 * treatment as the strip's, and a spoken "scratch that" must not mean two
 * different things on two surfaces. Re-exported so every existing
 * `from './state.js'` import keeps working unchanged. */
export { applyVoiceEdits, cleanDisfluencies, capitalizeFirst } from '../shared/voice-text.js';
