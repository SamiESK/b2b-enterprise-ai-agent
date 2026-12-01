'use strict';

/**
 * aiExcuse.js — keeps what the AI once said it could not do out of the prompt.
 *
 * 2026-10-28: a WhatsApp chat QuickMind had not read left the model to invent a
 * reason ("not allowed to read private chats"). Memory kept it as narrative:
 * "The AI clarified that it was not being blocked but rather that its
 * functionalities did not permit it to read private chat messages directly from
 * the user's screen." RECENT ACTIVITY puts every recent narrative into every
 * prompt, so from then on the model refused with the chat open in front of the
 * user, and each refusal was saved again.
 *
 * The extraction prompts no longer record such claims (config.js
 * NOT_THE_AI_EXCUSE). This takes the ones already stored out of what the model
 * is shown, a sentence at a time, and leaves the rows alone: the rest of a
 * narrative ("The user asked about the team's group chat.") still counts, and
 * the Memory page still shows the whole thing.
 */

// The AI as the one that could not, with nobody else named between the two:
// "the AI was unable to access the chat", "the assistant could not determine
// …", "the AI clarified that … its functionalities did not permit it". Not
// "the user asked the assistant to reply to Dana, who could not attend".
const SUBJECT = String.raw`\b(?:AI|assistant|QuickMind|the model)\b`;
const SOMEONE_ELSE = String.raw`\b(?:user|who|whom|whose|which|he|she|they|we)\b`;
const CANNOT = String.raw`\b(?:unable|could\s*not|couldn't|can\s*not|cannot|can't|not\s+able|no\s+access|not\s+(?:permitted|allowed)|(?:did|does|do)\s+not\s+(?:permit|allow)|declined|refused|lack(?:ed|s)?\s+(?:access|the\s+ability))\b`;
const AI_CANNOT = new RegExp(`${SUBJECT}(?:(?!${SOMEONE_ELSE})[^.!?])*?${CANNOT}`, 'i');
// …about reading, seeing or being let in: what an excuse is about.
const ABOUT_ACCESS = /\b(?:read|reading|access|accessible|see|view|extract|determine|identify|find|fulfil+|retrieve|open|private|privacy|permission|permit|functionalit\w*|capabilit\w*|limitation\w*)\b/i;
// "The inability to access cell content was due to …"
const INABILITY = /\binability\s+to\s+(?:access|read|see|view|open)\b/i;

// An age stamp in front of a memory: "(noted today) ", "(yesterday) ".
const STAMP = /^\([^)]{1,40}\)\s+/;

/** Does this sentence say what the AI could not do? */
function isAiExcuse(sentence) {
  const s = String(sentence || '');
  return (AI_CANNOT.test(s) && ABOUT_ACCESS.test(s)) || INABILITY.test(s);
}

/**
 * `text` without its sentences about what the AI could not do, keeping a
 * leading age stamp. '' when nothing else is left; `text` itself when nothing
 * was taken out.
 */
function withoutAiExcuses(text) {
  if (typeof text !== 'string' || !text) return text;
  const stamp = (text.match(STAMP) || [''])[0];
  const body = text.slice(stamp.length);
  const sentences = body.split(/(?<=[.!?]["”']?)\s+(?=["“'(]?[A-Z])/);
  const kept = sentences.filter((s) => !isAiExcuse(s));
  if (kept.length === sentences.length) return text;
  const rest = kept.join(' ').trim();
  return rest ? stamp + rest : '';
}

/** A list of memories with the excuses taken out and the emptied ones dropped. */
function memoriesWithoutAiExcuses(list) {
  return (list || []).map((m) => (typeof m === 'string' ? withoutAiExcuses(m) : m)).filter((m) => m !== '');
}

module.exports = { isAiExcuse, withoutAiExcuses, memoriesWithoutAiExcuses };
