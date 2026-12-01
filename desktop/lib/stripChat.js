'use strict';

/**
 * stripChat.js — the strip's conversation: what continues it, and what starts
 * a new one.
 *
 * 2026-11-04, from the user: "if i minimized it from a conversation i was
 * having, it should continue there but all the way down at the end of the
 * conversation. not the beginning of the chat."
 *
 * The minimize button and the hotkey closed the strip with 'strip-reset',
 * which emptied the thread, and reopening rebuilt it from the server's
 * "active conversation". The desktop never sets that for a strip chat (it
 * sends its own hist_ id, and the server marks a conversation active only when
 * a request names none), so the strip came back empty. One rule now:
 *
 *   · Closing the strip never ends the chat (minimize, the hotkey, the pill's
 *     icon). Only the + does, or main deciding on a new chat (below).
 *   · What the strip SHOWS is what the AI gets. A question typed into a thread
 *     on screen continues it, whatever app is behind the strip
 *     (priorForTyped).
 *   · When main starts a request with no prior turns while a chat is open
 *     (a spoken command from another app, one about highlighted text, the
 *     pill's command button, "Ask QuickMind" on a selection), that is a NEW
 *     chat and the strip shows one (startsNewChat, beginNewChat). Before, the
 *     strip appended such an answer under the old thread, and the request kept
 *     the old session's id, so the server put the old thread back into the
 *     prompt as "CURRENT SESSION — use as immediate context": the fresh start
 *     was neither fresh nor shown. Now the session starts over (a new history
 *     entry, no id for the server to reload) and the strip clears its thread
 *     as the + does. The old chat stays in history.
 */

/**
 * The prior turns a question typed into the strip carries.
 *   shown   — the thread the strip is showing (the renderer's conversation)
 *   kept    — main's copy (state.lastConversation)
 *   sameApp — focusTracker.shouldContinueConversation's answer
 * A thread on screen always continues. Main's copy, which the person cannot
 * see, continues only in the same app, as before.
 */
function priorForTyped({ shown = [], kept = [], sameApp = true } = {}) {
  if (Array.isArray(shown) && shown.length > 0) return shown;
  return sameApp && Array.isArray(kept) ? kept : [];
}

/**
 * Does a request main is starting begin a new chat? Only when it carries no
 * prior turns while a chat is open (the session has messages): with no chat
 * open there is nothing to start over from.
 */
function startsNewChat({ prior = [], sessionMessages = [] } = {}) {
  const carries = Array.isArray(prior) && prior.length > 0;
  const open = Array.isArray(sessionMessages) && sessionMessages.length > 0;
  return !carries && open;
}

/**
 * Begin a new chat on main's side: the conversation and its session, nothing
 * else. The request being made keeps what it brought with it (its highlighted
 * text, its screen picture, its attached file), which this never touches.
 * The caller saves the old chat to history first.
 */
function beginNewChat(st) {
  st.lastConversation = [];
  st.lastScreenContext = '';
  st.lastImportedConversationMeta = null;
  st.lastActiveConversationId = null;
  st.currentChatSessionId = null;
  st.sessionMessages = [];
  st.sessionStartTime = null;
}

module.exports = { priorForTyped, startsNewChat, beginNewChat };
