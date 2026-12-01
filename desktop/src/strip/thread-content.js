/* ══ WHAT A NEW CHAT WOULD CLEAR ══
 *
 * The strip's + (new chat) is enabled, and acts, only when the thread shows
 * something to clear. Two places asked that question with their own lists —
 * an exchange, or the meeting notes view — and both missed the third thing
 * the thread can hold: the meeting the user is asking about. "Ask about this
 * meeting" in the history viewer renders the meeting's summary straight into
 * the thread with no exchange and no notes view, so the + went grey and its
 * handler returned early (2026-10-26: "i now just wanna clear my mini strip
 * to click on the + sign for a new chat. i cant"). One rule, here, for both.
 */

/** The class the history viewer puts on the meeting block it renders into the thread. */
export const MEETING_CONTEXT_CLASS = 'conv-meeting-context';

/**
 * @param {Element|null} thread   the conversation thread element
 * @param {Document} [doc]        where the meeting notes view lives
 * @returns {boolean} an exchange, a meeting being asked about, or the meeting notes view is showing
 */
export function threadHasContent(thread, doc = typeof document !== 'undefined' ? document : null) {
  if (thread && thread.querySelector(`.conv-exchange, .${MEETING_CONTEXT_CLASS}`)) return true;
  return !!(doc && doc.querySelector('.meeting-notes-view.show'));
}
