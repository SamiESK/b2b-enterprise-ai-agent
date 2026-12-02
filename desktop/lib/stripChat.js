'use strict';


function priorForTyped({ shown = [], kept = [], sameApp = true } = {}) {
  if (Array.isArray(shown) && shown.length > 0) return shown;
  return sameApp && Array.isArray(kept) ? kept : [];
}

function startsNewChat({ prior = [], sessionMessages = [] } = {}) {
  const carries = Array.isArray(prior) && prior.length > 0;
  const open = Array.isArray(sessionMessages) && sessionMessages.length > 0;
  return !carries && open;
}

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
