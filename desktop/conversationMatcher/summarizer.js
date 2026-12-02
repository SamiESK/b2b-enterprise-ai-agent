
const SYSTEM_PROMPT =
  'You are a conversation summarizer. Given a conversation history, produce a JSON object with:\n' +
  '- "summary": 2-3 sentences describing what the conversation is about, any key conclusions, and open questions\n' +
  '- "topics": array of 3-8 key topics, entities, proper nouns, or subject areas discussed\n' +
  '- "keyFacts": array of up to 5 important facts, decisions, solutions, or outcomes from the conversation\n\n' +
  'Respond with ONLY valid JSON. No markdown fences, no explanation.';

function buildTranscript(messages, maxMessages = 40) {
  const msgs = Array.isArray(messages) ? messages : [];
  const sample =
    msgs.length > maxMessages
      ? [...msgs.slice(0, Math.floor(maxMessages / 2)), ...msgs.slice(-Math.floor(maxMessages / 2))]
      : msgs;

  return sample
    .map(m =>
      `${m.role === 'user' ? 'User' : 'Assistant'}: ${(m.content || '').replace(/\s+/g, ' ').slice(0, 600)}`
    )
    .join('\n');
}

async function summarize(conversation, chatFn) {
  const transcript = buildTranscript(conversation.messages);
  if (!transcript.trim()) return null;

  const userMessage =
    `Conversation title: "${conversation.title}"\n\n` +
    `Conversation:\n${transcript}`;

  try {
    const raw = await chatFn(SYSTEM_PROMPT, [{ role: 'user', content: userMessage }]);
    const cleaned = (raw || '')
      .trim()
      .replace(/^```(?:json)?\n?/i, '')
      .replace(/\n?```$/, '')
      .trim();

    const parsed = JSON.parse(cleaned);
    return {
      summary:  typeof parsed.summary  === 'string' ? parsed.summary  : '',
      topics:   Array.isArray(parsed.topics)   ? parsed.topics.map(String)   : [],
      keyFacts: Array.isArray(parsed.keyFacts) ? parsed.keyFacts.map(String) : [],
    };
  } catch {
    return null;
  }
}

module.exports = { summarize };
