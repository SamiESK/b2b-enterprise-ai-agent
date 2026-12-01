/**
 * matcher.js
 * Given a user's transcript and a list of imported conversations, asks the AI
 * which conversation (if any) the question is most likely about.
 *
 * Returns the matched conversation object or null.
 */

/**
 * Build a description of a conversation for the classifier prompt.
 * Uses the pre-generated summaryData when available (much richer and more accurate).
 * Falls back to a raw message preview for conversations not yet warmed up.
 */
function buildDescription(conv, index) {
  const date = conv.date ? ` (${conv.date.slice(0, 10)})` : '';
  const header = `[${index}] "${conv.title}"${date}`;

  if (conv.summaryData) {
    const { summary, topics, keyFacts } = conv.summaryData;
    const lines = [`  Summary: ${summary}`];
    if (topics?.length)   lines.push(`  Topics: ${topics.join(', ')}`);
    if (keyFacts?.length) lines.push(`  Key facts: ${keyFacts.join(' | ')}`);
    return `${header}\n${lines.join('\n')}`;
  }

  // Fallback: raw preview from first + last messages
  const msgs = conv.messages || [];
  const head = msgs.slice(0, 2);
  const tail = msgs.length > 2 ? msgs.slice(-2) : [];
  const combined = [...head];
  for (const m of tail) { if (!combined.includes(m)) combined.push(m); }
  const preview = combined
    .map(m => `  ${m.role === 'user' ? 'User' : 'AI'}: ${(m.content || '').replace(/\s+/g, ' ').slice(0, 150)}`)
    .join('\n');
  return `${header}\n${preview}`;
}

/**
 * @param {string} transcript — user's spoken/typed question
 * @param {Array}  conversations — imported conversations from the store
 * @param {Function} chatFn — chatCompletionWithMessages(systemPrompt, messages)
 * @returns {Object|null} matched conversation or null
 */
async function match(transcript, conversations, chatFn) {
  if (!conversations.length || !transcript.trim()) return null;

  const summaries = conversations.map(buildDescription).join('\n\n');

  // Conservative prompt: only match when the user is EXPLICITLY referencing a past
  // conversation. Task-oriented requests that act on current screen content
  // ("write a reply", "explain this", "fix this", "what does this mean", etc.)
  // must return "none" even if a conversation topic happens to be loosely related.
  const systemPrompt =
    'You are a conversation classifier with a strict matching policy.\n\n' +
    'MATCH (return the index) ONLY when the user is clearly asking to:\n' +
    '  - recall, continue, or reference a specific past conversation\n' +
    '  - e.g. "what did we say about X", "remember our discussion on Y", "go back to the Z topic"\n\n' +
    'DO NOT MATCH (return "none") when the user is:\n' +
    '  - performing a task on current content ("write a reply", "fix this", "rewrite", "summarize this")\n' +
    '  - asking about something they can see right now ("what does this mean", "explain this email")\n' +
    '  - asking a general knowledge question with no explicit reference to a past conversation\n\n' +
    'Reply with ONLY the integer index (0-based) of the matching conversation, or "none". ' +
    'No explanation, no punctuation — just the number or "none". When in doubt, return "none".';

  const messages = [
    {
      role: 'user',
      content:
        `User question: "${transcript}"\n\n` +
        `Imported conversations:\n${summaries}\n\n` +
        `Index (0–${conversations.length - 1}) or "none"?`,
    },
  ];

  try {
    const response = await chatFn(systemPrompt, messages, { maxTokens: 5 });
    const answer = (response || '').trim().toLowerCase();
    console.log('[QM Matcher] AI answer:', JSON.stringify(answer));
    if (!answer || answer === 'none') return null;
    const idx = parseInt(answer, 10);
    if (isNaN(idx) || idx < 0 || idx >= conversations.length) return null;
    return conversations[idx];
  } catch (err) {
    console.log('[QM Matcher] error:', err?.message);
    return null;
  }
}

module.exports = { match };
