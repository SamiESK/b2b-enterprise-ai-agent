/* ══ ACTIONS ══ */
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

// A NEW CHAT. One function for the + and for the new chats main decides on
// (lib/stripChat.js: a spoken command that starts fresh, "Ask QuickMind" on a
// selection, a data wipe), so both clear the same things. Main has already
// started its new session when it asks (`fromMain`), so nothing goes back to
// it: sent then, "forget the session" would land on the NEW chat's first turn.
// An answer still coming in keeps its thread — the + is greyed then, and a
// request from main waits for nothing.
export function startNewChat({ fromMain = false } = {}) {
  if (!threadHasContent(convThread)) return false; // already a new chat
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
  // A meeting being asked about put its own prompt in the field; the new chat is a plain one.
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
  // Re-apply after animation completes so button states reflect the now-empty thread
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
