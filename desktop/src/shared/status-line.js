/* ══ STATUS LINE ══
   Shared, framework-free helpers for the streaming status indicator — the phase
   glyph + shimmering label the user sees while a turn is being worked on. Both
   renderers (strip conv-renderer.js, overlay ipc-handlers.js) import this so the
   phase→glyph mapping and the model-handoff mark live in ONE place. Styling is in
   desktop/css/action-cards.css (classes namespaced `qms-*`).

   The server narrates each phase over SSE ({ type:'status', phase, label }); the
   phase drives the glyph's COLOUR and icon — violet = reading what you gave it,
   teal = reaching outside, blue = QuickMind's own memory/output, neutral = idle.
   `.qms-ring` orbits while waiting on the network; `.qms-pulse` is the default
   breathing dot. Once the model starts emitting tokens the glyph is swapped for
   the provider's mark. */

// Compact 24-viewBox stroke icons (currentColor inherits the glyph tint).
const I = {
  doc:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>',
  wave:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="9" x2="4" y2="15"/><line x1="9" y1="4" x2="9" y2="20"/><line x1="14" y1="7" x2="14" y2="17"/><line x1="19" y1="10" x2="19" y2="14"/></svg>',
  screen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
  layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 2 7l10 5 10-5-10-5z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/></svg>',
  globe:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/></svg>',
  spark:  '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M12 2.5l1.9 5.9 5.9 1.9-5.9 1.9L12 18l-1.9-5.8L4.2 10.3l5.9-1.9L12 2.5z"/></svg>',
  // The two RING phases depict the ACT, not the place. `globe` said "the
  // internet" while the label already said "Searching the web" — the glyph
  // added nothing; a magnifier says what is being done. Same for file_gen:
  // the plain `doc` is what the `file` phase uses for READING one, so the
  // two were indistinguishable at 13px. The plus is the difference between
  // looking at a document and making one. Stroke 1.9 — these two carry an
  // orbiting arc at the same radius, and 2.0 crowded it.
  magnifier: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
  docPlus:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>',
};

// phase → { colour class, icon key, ring? }. Unknown phases fall back to the
// breathing "thinking" dot so a new server phase never renders blank.
const PHASE = {
  file:     { c: 'qms-v', icon: 'doc',    ring: false },
  meeting:  { c: 'qms-v', icon: 'wave',   ring: false },
  screen:   { c: 'qms-v', icon: 'screen', ring: false },
  context:  { c: 'qms-b', icon: 'layers', ring: false },
  memory:   { c: 'qms-b', icon: 'spark',  ring: false },
  search:   { c: 'qms-t', icon: 'magnifier', ring: true },
  file_gen: { c: 'qms-b', icon: 'docPlus',   ring: true },
  thinking: { pulse: true },
};

// A company's app (ADR 0037) names no model and shows no provider's logo: every
// answer is the company's AI, under its own mark (the brand preload swaps the
// fallback below for the company's logo).
function _isCompanyApp() {
  try { const b = window.qmBrand && window.qmBrand.get(); return !!(b && b.enterprise); } catch { return false; }
}

// model string → provider mark. Reuses the logos already shipped in assets/icons.
function modelMark(model) {
  const m = String(model || '').toLowerCase();
  if (/web\s*search|search(ing)?\b/.test(m)) return { web: true };
  if (_isCompanyApp()) return { src: 'assets/icons/1-icon.png' };
  if (/claude|anthropic|opus|sonnet|haiku/.test(m)) return { src: 'assets/icons/claude-ai-icon.svg' };
  if (/gpt|openai|chatgpt|\bo[0-9]/.test(m))         return { src: 'assets/icons/chatgpt-icon.svg' };
  if (/gemini|google|palm/.test(m))                  return { src: 'assets/icons/google-gemini-icon.svg' };
  if (/llama|meta/.test(m))                          return { src: 'assets/icons/meta-color.svg' };
  return { src: 'assets/icons/1-icon.png' }; // QuickMind fallback
}

// The pill (floating-btn.js) is a CLASSIC script in this same document and
// can't import ES modules — publish the vocabulary so its busy-state renderer
// draws the same glyph for the same phase instead of keeping a private copy
// that silently drifts when a new server phase lands.
try { window._qmPhaseVocab = { PHASE, ICONS: I }; } catch { /* non-DOM host */ }

/** HTML for a fresh status glyph, for the initial think-row markup. */
export function glyphHTML(phase = 'thinking') {
  const p = PHASE[phase] || PHASE.thinking;
  if (p.pulse) return '<span class="qms-glyph qms-pulse"><i></i></span>';
  return `<span class="qms-glyph ${p.c}${p.ring ? ' qms-ring' : ''}">${I[p.icon] || ''}</span>`;
}

/**
 * Reconfigure an existing `.qms-glyph` span for a phase (or a model handoff).
 * @param {HTMLElement} el  the glyph span
 * @param {object} o
 * @param {string} [o.phase]  server phase name; 'model' swaps in the provider mark
 * @param {string} [o.model]  model string (when phase === 'model')
 */
export function setGlyph(el, { phase = 'thinking', model = '' } = {}) {
  if (!el) return;
  if (phase === 'model') {
    const mk = modelMark(model);
    el.className = 'qms-mchip' + (mk.web ? ' qms-web' : '');
    el.innerHTML = mk.web ? I.globe : `<img src="${mk.src}" alt="">`;
    return;
  }
  const p = PHASE[phase] || PHASE.thinking;
  if (p.pulse) { el.className = 'qms-glyph qms-pulse'; el.innerHTML = '<i></i>'; return; }
  el.className = `qms-glyph ${p.c}${p.ring ? ' qms-ring' : ''}`;
  el.innerHTML = I[p.icon] || '';
}
