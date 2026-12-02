
const I = {
  doc:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>',
  wave:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="9" x2="4" y2="15"/><line x1="9" y1="4" x2="9" y2="20"/><line x1="14" y1="7" x2="14" y2="17"/><line x1="19" y1="10" x2="19" y2="14"/></svg>',
  screen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
  layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 2 7l10 5 10-5-10-5z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/></svg>',
  globe:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/></svg>',
  spark:  '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M12 2.5l1.9 5.9 5.9 1.9-5.9 1.9L12 18l-1.9-5.8L4.2 10.3l5.9-1.9L12 2.5z"/></svg>',
  magnifier: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
  docPlus:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>',
};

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

function _isCompanyApp() {
  try { const b = window.qmBrand && window.qmBrand.get(); return !!(b && b.enterprise); } catch { return false; }
}

function modelMark(model) {
  const m = String(model || '').toLowerCase();
  if (/web\s*search|search(ing)?\b/.test(m)) return { web: true };
  if (_isCompanyApp()) return { src: 'assets/icons/1-icon.png' };
  if (/claude|anthropic|opus|sonnet|haiku/.test(m)) return { src: 'assets/icons/claude-ai-icon.svg' };
  if (/gpt|openai|chatgpt|\bo[0-9]/.test(m))         return { src: 'assets/icons/chatgpt-icon.svg' };
  if (/gemini|google|palm/.test(m))                  return { src: 'assets/icons/google-gemini-icon.svg' };
  if (/llama|meta/.test(m))                          return { src: 'assets/icons/meta-color.svg' };
  return { src: 'assets/icons/1-icon.png' };
}

try { window._qmPhaseVocab = { PHASE, ICONS: I }; } catch { }

export function glyphHTML(phase = 'thinking') {
  const p = PHASE[phase] || PHASE.thinking;
  if (p.pulse) return '<span class="qms-glyph qms-pulse"><i></i></span>';
  return `<span class="qms-glyph ${p.c}${p.ring ? ' qms-ring' : ''}">${I[p.icon] || ''}</span>`;
}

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
