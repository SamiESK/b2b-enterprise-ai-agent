import { refreshScrollAffordance } from './conv-renderer.js';
/* ══ STATE MACHINE ══ */
import {
  S, STATE_LABELS, cur, setCur, CFG, isProc,
  streamText, fadingNow, modelDisplayLabel, setViewModeValue
} from './state.js';
import {
  strip, stateLabel, transcriptSection, transcriptInput, commandSection,
  resultSection, actionBar, resultBody, resultMeta, resultPlaceholder,
  intentChip, sendBtn, convThread, thinkingIndicator,
  _streamingThinkRowEl, _showThinking, _hideThinking
} from './elements.js';
import {
  adjustHeight, applyStripMode, STRIP_MODE, _stripMode, setStripMode, startFadeTimer
} from './fade.js';
import { getFadeMs } from './state.js';
import { threadHasContent } from './thread-content.js';

export function setState(s) {
  setCur(s);
  strip.classList.remove('s-listening','s-thinking','s-done','s-error');
  if (s === S.LISTENING)   strip.classList.add('s-listening');
  if (s === S.THINKING)    strip.classList.add('s-thinking');
  if (s === S.DONE)        strip.classList.add('s-done');
  if (s === S.ERROR)       strip.classList.add('s-error');

  if (stateLabel) stateLabel.textContent = STATE_LABELS[s] || s;

  const showTranscript = [S.LISTENING,S.TRANSCRIBED,S.THINKING,S.DONE,S.ERROR].includes(s);
  const showCommand    = [S.TRANSCRIBED,S.THINKING,S.DONE].includes(s);
  const showResult     = [S.TRANSCRIBED,S.THINKING,S.DONE].includes(s);
  const showActions    = s === S.DONE || (s === S.TRANSCRIBED && convThread.children.length > 0);

  transcriptSection.classList.toggle('show', showTranscript);
  if (showTranscript) transcriptInput.style.display = 'block';
  commandSection.classList.toggle('show', showCommand);
  resultSection.classList.toggle('show', showResult);
  actionBar.classList.toggle('show', showActions);

  if (showResult && _stripMode === STRIP_MODE.MINIMIZED && convThread.children.length > 0) {
    setStripMode(STRIP_MODE.OPEN);
  }
  try { applyStripMode(); } catch {}

  // EMPTY STATE — shown whenever the thread is empty and nothing is in flight.
  // This used to require s === S.TRANSCRIBED, a state a new chat never passes
  // through, so the element existed and was never seen: opening the strip or
  // starting a new chat just showed a blank panel. THINKING/DONE are excluded
  // because a greeting under a streaming answer reads as a bug, not a welcome.
  if (resultPlaceholder) {
    const empty = convThread.children.length === 0 && (s === S.IDLE || s === S.TRANSCRIBED || s === S.LISTENING);
    resultPlaceholder.style.display = empty ? 'flex' : 'none';
    if (empty) { try { window._qm_refreshGreeting && window._qm_refreshGreeting(); } catch {} }
  }

  if (s === S.TRANSCRIBED) {
    _hideThinking();
    resultBody.style.display = 'none';
    resultMeta.style.display = 'none';
  } else if (s === S.THINKING) {
    if (!_streamingThinkRowEl) {
      _showThinking(modelDisplayLabel());
    }
    resultBody.style.display = 'none';
    resultMeta.style.display = 'none';
  } else if (s === S.DONE) {
    _hideThinking();
    resultBody.style.display = 'none';
    resultMeta.style.display = 'none';
    // AUTO-DISMISS starts here, when the answer lands. It used to start only
    // on mouseleave, so a strip the pointer never entered never minimized.
    if (CFG.autoDismiss) startFadeTimer(getFadeMs());
    if (CFG.autoCopy && streamText) {
      console.log(`[clipboard] strip autoCopy on DONE — "${streamText.slice(0, 40)}..."`);
      try { window.stripAPI.copyToClipboard(streamText); } catch { navigator.clipboard.writeText(streamText).catch(() => {}); }
    }
  } else if (s === S.ERROR) {
    // An error is terminal for the turn: nothing is thinking any more.
    _hideThinking();
  }

  if (isProc || s === S.THINKING) {
    sendBtn.classList.add('stop-mode');
    sendBtn.disabled = false;
    sendBtn.title = 'Stop generating';
  } else {
    sendBtn.classList.remove('stop-mode');
    sendBtn.disabled = s === S.LISTENING;
    sendBtn.title = 'Send (↵) — or Shift+↵ to paste directly without AI';
  }

  // The + (new chat) is live whenever the thread shows something to clear —
  // one rule with its handler (thread-content.js), so a meeting being asked
  // about counts the way an exchange does.
  const discardBtn = document.getElementById('discardBtn');
  if (discardBtn) discardBtn.disabled = !!(isProc || s === S.THINKING) || !threadHasContent(convThread);

  adjustHeight();
  setTimeout(adjustHeight, 280);
}

export function showError(msg) {
  setState(S.ERROR);
  if (stateLabel) stateLabel.textContent = msg;
}

/* ── Window-level view mode (collapsed pill ⇄ expanded strip) ──────────────
   Sibling to setState() above, but orthogonal: this toggles which of the two
   top-level DOM sections (#collapsedView / #strip) is on screen. Driven by
   main (windowManager.js expandStrip/collapseStrip) via the 'strip-morph' IPC
   phases handled in ipc-handlers.js — this function only applies the DOM
   side of it. The window's own focusability/bounds are main-process concerns
   and are not touched here. */
export function setViewMode(mode, restRung) {
  setViewModeValue(mode);
  // qm-expanded is kept for the rules that key off it (hotkey badges, toasts
  // that live OUTSIDE the surface), but it no longer display:none-swaps the
  // pill and strip — they're layers of one surface now and cross-fade instead.
  document.body.classList.toggle('qm-expanded', mode === 'expanded');
  // The surface engine owns the box: expanding goes to the panel rung of the
  // ladder; collapsing returns to the rung main decided the pill will REST on
  // (`restRung`), so the content box lands on the same shape the glass is
  // shrinking to. Normally that is 'pill' (cursor on it) or 'bar', but
  // 'dictation'/'command' come through when a recording is still live at close
  // (collapseStrip pins the listening rung then): the pill has to land on the
  // 150x46 listening capsule so its waveform stays on screen, not a sliver that
  // only reappears on hover. Anything else — or no rung — defaults to 'bar',
  // which keeps old callers working. (A BUSY pill mid-turn is rerouted by the
  // engine itself.)
  const COLLAPSE_RUNGS = { pill: 'pill', dictation: 'dictation', command: 'command' };
  const rung = mode === 'expanded' ? 'panel' : (COLLAPSE_RUNGS[restRung] || 'bar');
  try { window.QMSurface?.setState(rung); } catch {}
  // Re-ask "is there anything below?" on the way in. The strip's DOM survives
  // being hidden, so the jump-to-bottom button keeps whatever state it held
  // when the strip last closed — typically `show`, set mid-stream — and would
  // otherwise greet the user pointing at nothing.
  if (mode === 'expanded') { try { refreshScrollAffordance(); } catch {} }
}

// Expose for lazy calls — same pattern as _qm_setState, and lets the ported
// pill script (floating-btn.js, a classic script sharing this document) and
// the morph tween code call in without an ES-module import.
window._qm_setState = setState;
window._qm_showError = showError;
window._qm_setViewMode = setViewMode;
