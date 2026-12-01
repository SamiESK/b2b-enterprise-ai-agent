/* assistant-note.js — how a QuickMind Assistant run ended, as one line under
   the answer that started it (ADR 0025). The run itself happened on screen,
   with its own confirm card by the hand; the conversation keeps the outcome so
   it can be read back later. Shared by the strip and the main window's chat. */

const MARK = { done: '✓ ', failed: '✕ ', refused: '✕ ' };
const COLOR = { done: '#22c55e', failed: '#f87171', refused: '#f87171' };

/** The line for a run's result `{ status, message }`, or null when there is nothing to say. */
export function assistantNote(result) {
  const r = result && typeof result === 'object' ? result : {};
  const message = typeof r.message === 'string' ? r.message.trim() : '';
  if (!message) return null;
  const el = document.createElement('div');
  el.className = 'qm-assistant-note';
  el.dataset.status = String(r.status || '');
  el.style.cssText = `font-size:12px;margin-top:8px;font-weight:600;color:${COLOR[r.status] || 'rgba(148,153,163,.95)'};`;
  el.textContent = (MARK[r.status] || '') + message;
  return el;
}

/** Put the line under the last AI message matching `selector` in `root` (else at its end). */
export function appendAssistantNote(root, selector, result) {
  const note = assistantNote(result);
  if (!note || !root) return null;
  const all = root.querySelectorAll(selector);
  const last = all.length ? all[all.length - 1] : null;
  if (last) last.appendChild(note); else root.appendChild(note);
  try { note.scrollIntoView({ block: 'nearest' }); } catch {}
  return note;
}
