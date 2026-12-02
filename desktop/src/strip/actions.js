import {
  S, CFG, streamText, setStreamText, cur, isProc,
  setConversation, setOriginalScreenContext,
  setActiveImportedId, setActiveImportedTitle, setActiveImportedSource,
  setActiveConversationId, getFadeMs
} from './state.js';
import { cmdInput, transcriptInput, convThread, intentChip, resultTime } from './elements.js';
import { clearFadeTimer, startFadeTimer, STRIP_MODE, setStripMode, _closeAllPanels } from './fade.js';
import { clearConvThread } from './conv-renderer.js';
import { updateActiveConvoBar } from './conversation-viewer.js';
import { threadHasContent } from './thread-content.js';

document.getElementById('copyBtn').addEventListener('click', async () => {
  if (!streamText) return;
  clearFadeTimer();
  console.log(`[clipboard] strip copyBtn click — "${streamText.slice(0, 40)}..."`);
  try { window.stripAPI.copyToClipboard(streamText); } catch { await navigator.clipboard.writeText(streamText); }
  const btn = document.getElementById('copyBtn');
  btn.textContent = '✓ Copied';
  setTimeout(() => { btn.textContent = 'Copy'; if (CFG.autoDismiss) startFadeTimer(getFadeMs()); }, 1400);
});

export function startNewChat({ fromMain = false } = {}) {
  if (!threadHasContent(convThread)) return false;
  if (fromMain && (isProc || cur === S.THINKING)) return false;
  clearFadeTimer();
  _closeAllPanels();
  try { window._qm_closeMeetingNotesView?.(); } catch {}
  setConversation([]);
  setOriginalScreenContext('');
  setActiveImportedId(null);
  setActiveImportedTitle('');
  setActiveImportedSource('');
  setActiveConversationId(null);
  setStreamText('');
  clearConvThread(true);
  transcriptInput.value = '';
  cmdInput.dataset.placeholder = 'Ask anything';
  const t = document.getElementById('threadCount');
  if (t) t.remove();
  updateActiveConvoBar();
  if (!fromMain) {
    try { window.stripAPI.saveConversation([]); } catch {}
    try { window.stripAPI.clearConv(); } catch {}
  }
  setStripMode(STRIP_MODE.MINIMIZED);
  if (typeof window._qm_setState === 'function') window._qm_setState(S.TRANSCRIBED);
  setTimeout(() => { if (typeof window._qm_setState === 'function') window._qm_setState(S.TRANSCRIBED); }, 220);
  return true;
}

document.getElementById('discardBtn').addEventListener('click', () => { startNewChat(); });

export function showError(msg) {
  if (typeof window._qm_setState === 'function') {
    window._qm_setState(S.ERROR);
    const stateLabel = document.getElementById('stateLabel');
    if (stateLabel) stateLabel.textContent = msg;
  }
}
