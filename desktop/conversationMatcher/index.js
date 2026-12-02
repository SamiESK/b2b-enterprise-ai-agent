
const { match }   = require('./matcher');
const { append }  = require('./updater');
const { warmup }  = require('./warmup');

let _chatFn = null;
let _store  = null;

function init({ chatCompletionWithMessages, store }) {
  _chatFn = chatCompletionWithMessages;
  _store  = store;
}

async function findMatch(transcript) {
  if (!_chatFn || !_store) return null;
  const conversations = _store.get('importedConversations') || [];
  if (!conversations.length) return null;
  return match(transcript, conversations, _chatFn);
}

function appendExchange(conversationId, userMessage, assistantMessage) {
  if (!_store) return;
  append(_store, conversationId, userMessage, assistantMessage);
}

function warmupConversations(conversations) {
  if (!_chatFn || !_store || !conversations?.length) return;
  warmup(conversations, _store, _chatFn).catch(err =>
    console.error('[QM Warmup] Unexpected error:', err?.message)
  );
}

module.exports = { init, findMatch, appendExchange, warmupConversations };
