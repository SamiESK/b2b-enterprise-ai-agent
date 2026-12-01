/* ══ QUICKMIND ASSISTANT IN THE STRIP ══ (ADR 0025)

   A run started from the strip (a typed command or a spoken one) shows here:
   its card under the answer (src/shared/assistant-surface.js), the pill while
   the strip is folded (floating-btn.js setPillAssistant), and no auto-dismiss
   while it waits on the user. Main opens the strip for a question or a
   confirmation (ipc/assistant.js stripSurface). */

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
  onResize: () => { try { adjustHeight(); } catch { /* the strip is closing */ } },
  onState: (s) => {
    // The user's turn holds the strip open (fade.js reads this); once they
    // have answered, it may fold into the pill again while the hand works.
    window._qm_assistantWaiting = !!s.waiting;
    if (s.waiting) {
      try { clearFadeTimer(); } catch { /* no timer */ }
    } else if (_wasWaiting && CFG.autoDismiss) {
      try { startFadeTimer(getFadeMs()); } catch { /* no strip */ }
    }
    _wasWaiting = !!s.waiting;
    try {
      if (typeof window.setPillAssistant === 'function') window.setPillAssistant({ ...s, glyph: buddySvg(s.face || 'work', 26) });
    } catch { /* the pill's own problem */ }
  },
});

try { if (A.onAssistantEvent) A.onAssistantEvent((ev) => assistant.event(ev)); } catch { /* an older preload */ }
// Folding the strip away resets it, and opening it again rebuilds the thread
// from the saved conversation: the run's card (its summary) goes back under
// its request each time (conv-renderer.js reattachAssistantRun).
window._qm_reattachAssistantRun = () => {
  const el = assistant.card;
  if (el && !el.isConnected) reattachAssistantRun(el);
};
document.addEventListener('keydown', (e) => { assistant.keydown(e); }, true);
