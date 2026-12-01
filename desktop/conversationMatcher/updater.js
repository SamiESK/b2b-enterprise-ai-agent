/**
 * updater.js
 * Appends a new Q&A exchange to an imported conversation in the store,
 * keeping the persisted history in sync with what the user just discussed.
 */

/**
 * @param {Object} store — electron-store instance
 * @param {string} conversationId — id of the imported conversation to update
 * @param {string} userMessage — the user's question/transcript
 * @param {string} assistantMessage — the AI's full response
 */
function append(store, conversationId, userMessage, assistantMessage) {
  const conversations = store.get('importedConversations') || [];
  const idx = conversations.findIndex(c => c.id === conversationId);
  if (idx === -1) return;

  const now = new Date().toISOString();
  const conv = { ...conversations[idx] };
  conv.messages = [
    ...(conv.messages || []),
    { role: 'user',      content: userMessage,      timestamp: now },
    { role: 'assistant', content: assistantMessage,  timestamp: now },
  ];
  conv.messageCount = conv.messages.length;
  conv.date = now; // bump date so the conversation sorts as recently updated

  const updated = [...conversations];
  updated[idx] = conv;
  store.set('importedConversations', updated);
}

module.exports = { append };
