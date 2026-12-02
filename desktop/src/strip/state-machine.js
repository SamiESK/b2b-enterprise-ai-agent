import { refreshScrollAffordance } from './conv-renderer.js';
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
    if (CFG.autoDismiss) startFadeTimer(getFadeMs());
    if (CFG.autoCopy && streamText) {
      console.log(`[clipboard] strip autoCopy on DONE — "${streamText.slice(0, 40)}..."`);
      try { window.stripAPI.copyToClipboard(streamText); } catch { navigator.clipboard.writeText(streamText).catch(() => {}); }
    }
  } else if (s === S.ERROR) {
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

  const discardBtn = document.getElementById('discardBtn');
  if (discardBtn) discardBtn.disabled = !!(isProc || s === S.THINKING) || !threadHasContent(convThread);

  adjustHeight();
  setTimeout(adjustHeight, 280);
}

export function showError(msg) {
  setState(S.ERROR);
  if (stateLabel) stateLabel.textContent = msg;
}

export function setViewMode(mode, restRung) {
  setViewModeValue(mode);
  document.body.classList.toggle('qm-expanded', mode === 'expanded');
  const COLLAPSE_RUNGS = { pill: 'pill', dictation: 'dictation', command: 'command' };
  const rung = mode === 'expanded' ? 'panel' : (COLLAPSE_RUNGS[restRung] || 'bar');
  try { window.QMSurface?.setState(rung); } catch {}
  if (mode === 'expanded') { try { refreshScrollAffordance(); } catch {} }
}

window._qm_setState = setState;
window._qm_showError = showError;
window._qm_setViewMode = setViewMode;
