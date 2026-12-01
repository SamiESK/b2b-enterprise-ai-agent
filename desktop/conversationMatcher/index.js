/**
 * conversationMatcher/index.js
 * Public API for automatic imported-conversation matching.
 *
 * Usage in main.js:
 *   const conversationMatcher = require('./conversationMatcher');
 *   conversationMatcher.init({ chatCompletionWithMessages, store });
 *
 *   // After transcription:
 *   const match = await conversationMatcher.findMatch(transcript);
 *   if (match) { ... use match.messages as conversation history ... }
 *
 *   // After AI response:
 *   conversationMatcher.appendExchange(match.id, transcript, aiResponse);
 */

const { match }   = require('./matcher');
const { append }  = require('./updater');
const { warmup }  = require('./warmup');

let _chatFn = null;
let _store  = null;

/**
 * Must be called once at startup before any other method.
 * @param {{ chatCompletionWithMessages: Function, store: Object }} deps
 */
function init({ chatCompletionWithMessages, store }) {
  _chatFn = chatCompletionWithMessages;
  _store  = store;
}

/**
 * Find the imported conversation most relevant to the given transcript.
 * Returns the full conversation object (with .messages) or null.
 *
 * @param {string} transcript
 * @returns {Promise<Object|null>}
 */
async function findMatch(transcript) {
  if (!_chatFn || !_store) return null;
  const conversations = _store.get('importedConversations') || [];
  if (!conversations.length) return null;
  return match(transcript, conversations, _chatFn);
}

/**
 * Append a completed Q&A exchange to the matched conversation in the store.
 *
 * @param {string} conversationId
 * @param {string} userMessage
 * @param {string} assistantMessage
 */
function appendExchange(conversationId, userMessage, assistantMessage) {
  if (!_store) return;
  append(_store, conversationId, userMessage, assistantMessage);
}

/**
 * Summarize newly imported conversations in the background (fire-and-forget).
 * Skips conversations that already have a summaryData field.
 * Pass the full conversation objects (with .messages).
 *
 * @param {Object[]} conversations
 */
function warmupConversations(conversations) {
  if (!_chatFn || !_store || !conversations?.length) return;
  // Fire and forget — never blocks the caller
  warmup(conversations, _store, _chatFn).catch(err =>
    console.error('[QM Warmup] Unexpected error:', err?.message)
  );
}

module.exports = { init, findMatch, appendExchange, warmupConversations };
