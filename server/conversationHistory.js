'use strict';

/**
 * conversationHistory.js — the conversation a client sends with a follow-up,
 * made safe to hand the model (moved out of routes/ai.js, 2026-11-09).
 *
 *   - only 'user' and 'assistant' messages, the last TOKENS.historyMaxMessages;
 *   - vision (array) content rebuilt item by item, never passed through;
 *   - every message WHOLE.
 *
 * Each message used to be cut to its first 10,000 characters
 * (TOKENS.historyMaxMsgChars), with no word that it was: after an answer
 * listing 183 facilities, "now sort that list by cluster" reached the model
 * with the first dozen of them ("fix the follow up"). The answer being
 * continued went back as its start and end instead (answerContinue.forModel),
 * the one exception. Now nothing here cuts; how much of the conversation the
 * answering model reads is decided where the model is known, just before the
 * request goes out (historyFit.js, in llmGateway.llmStreamWithHistory).
 */

const { TOKENS } = require('./config');

// Max items kept per vision content array — 35 attach images (the scanned-PDF
// cap) plus a few text parts.
const HISTORY_MAX_CONTENT_ITEMS = 40;

// Rebuild a client-supplied vision content array, keeping ONLY the shapes the
// downstream consumers understand (processConversationStream pushes these
// straight into the OpenAI-format messages OpenRouter/llmClient receive):
//   {type:'text', text}                — whole
//   {type:'image_url', image_url:{url}} — url capped at the screenshot byte limit
//   {type:'image', ...}                 — Anthropic-style block, size-capped
// Everything else (unknown types, extra fields on text items, oversized
// payloads) is dropped — history is client-controlled JSON and used to flow
// into the prompt unvalidated.
function sanitizeContentArray(content) {
  const parts = [];
  for (const p of content.slice(0, HISTORY_MAX_CONTENT_ITEMS)) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text' && typeof p.text === 'string') {
      parts.push({ type: 'text', text: p.text });
    } else if (p.type === 'image_url' && p.image_url && typeof p.image_url.url === 'string'
               && p.image_url.url.length <= TOKENS.screenCaptureMaxBytes) {
      parts.push({ type: 'image_url', image_url: p.image_url });
    } else if (p.type === 'image' && JSON.stringify(p).length <= TOKENS.screenCaptureMaxBytes) {
      parts.push(p);
    }
  }
  return parts;
}

/**
 * Validate the conversationHistory array from the client (or the saved
 * conversation): only user/assistant messages, the most recent
 * TOKENS.historyMaxMessages of them, each whole.
 */
function sanitizeHistory(history) {
  if (!Array.isArray(history) || history.length === 0) return [];
  return history
    .filter(m => m && (m.role === 'user' || m.role === 'assistant'))
    .slice(-TOKENS.historyMaxMessages)
    .map((m) => {
      if (typeof m.content === 'string') return { role: m.role, content: m.content };
      // Vision arrays — validate each item (see sanitizeContentArray)
      if (Array.isArray(m.content)) return { role: m.role, content: sanitizeContentArray(m.content) };
      return { role: m.role, content: String(m.content || '') };
    })
    // A vision message whose every item was dropped carries nothing — remove it
    // rather than sending providers an empty content array.
    .filter(m => typeof m.content === 'string' || m.content.length > 0);
}

module.exports = { sanitizeHistory, sanitizeContentArray, HISTORY_MAX_CONTENT_ITEMS };
