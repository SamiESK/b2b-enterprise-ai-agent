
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
  conv.date = now;

  const updated = [...conversations];
  updated[idx] = conv;
  store.set('importedConversations', updated);
}

module.exports = { append };
