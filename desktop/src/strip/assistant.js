
import { createAssistantSurface, buddySvg } from '../shared/assistant-surface.js';
import { mountAssistantRun, reattachAssistantRun } from './conv-renderer.js';
import { adjustHeight, clearFadeTimer, startFadeTimer } from './fade.js';
import { CFG, getFadeMs } from './state.js';

const A = window.stripAPI || {};
let _wasWaiting = false;

export const assistant = createAssistantSurface({
  api: {
    answer: (id, p) => A.assistantAnswer && A.assistantAnswer(id, p),
    confirm: (id, p) => A.assistantConfirm && A.assistantConfirm(id, p),
    activity: () => A.assistantActivity && A.assistantActivity(),
    stop: () => A.assistantStop && A.assistantStop(),
    speak: (t) => (A.assistantSpeak ? A.assistantSpeak(t) : null),
    transcribe: (a, m, h) => (A.assistantTranscribe ? A.assistantTranscribe(a, m, h) : null),
  },
  mount: (el) => mountAssistantRun(el),
  reattach: (el) => reattachAssistantRun(el),
  onResize: () => { try { adjustHeight(); } catch { } },
  onState: (s) => {
    window._qm_assistantWaiting = !!s.waiting;
    if (s.waiting) {
      try { clearFadeTimer(); } catch { }
    } else if (_wasWaiting && CFG.autoDismiss) {
      try { startFadeTimer(getFadeMs()); } catch { }
    }
    _wasWaiting = !!s.waiting;
    try {
      if (typeof window.setPillAssistant === 'function') window.setPillAssistant({ ...s, glyph: buddySvg(s.face || 'work', 26) });
    } catch { }
  },
});

try { if (A.onAssistantEvent) A.onAssistantEvent((ev) => assistant.event(ev)); } catch { }
window._qm_reattachAssistantRun = () => {
  const el = assistant.card;
  if (el && !el.isConnected) reattachAssistantRun(el);
};
document.addEventListener('keydown', (e) => { assistant.keydown(e); }, true);
