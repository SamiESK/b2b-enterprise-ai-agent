'use strict';

/**
 * historyFit.js — what of a conversation goes back to the model with a
 * follow-up (2026-11-09).
 *
 * Every earlier message went back cut to its first 10,000 characters
 * (routes/ai.js sanitizeHistory), and on the phone, whose follow-ups read the
 * saved chat as a CURRENT SESSION block (memory.formatSessionContext), to
 * 1,200; neither said so. After an answer listing 183 facilities from a
 * company's data source, "now sort that list by cluster" reached the model with
 * the first dozen of them, and a partial list could come back as if it were
 * whole. "Fix the follow up": the conversation now goes back whole.
 *
 * Whole, as far as the model that answers can read: a request longer than its
 * window is refused, and on a person's or a company's own key nothing switches
 * model (ADR 0022: byok_too_long).
 *
 *   - A follow-up's messages (desktop, and any client that sends its thread)
 *     are sized just before they go out, to the window of the model that
 *     answers (`fitHistory`, in llmGateway.llmStreamWithHistory, every key;
 *     answerRoom.windowFor).
 *   - The phone's CURRENT SESSION block is built before the model is chosen,
 *     so it is sized to the smallest window QuickMind routes to (`fitSession`,
 *     SESSION_BUDGET_CHARS, about 250,000 characters: the 183 facilities fit).
 *
 * Either way every message goes whole while it fits; past that the OLDEST go
 * first, and a note in their place says so. The newest goes whole whenever it
 * fits at all; when even it does not, its start and its end go, with a note on
 * what is left out between them (the end is where a follow-up or a Continue
 * picks up).
 *
 * Sized in characters at 2.5 a token, the figure for data and lists (prose
 * runs nearer 4), so a fit never overfills; after it the answer's room
 * (answerRoom.js) and the long-request handling (promptTooLong.js) are the
 * backstops they always were.
 */

const { windowFor, PREVIOUS_ROOM, UNLISTED_WINDOW } = require('./answerRoom');

const CHARS_PER_TOKEN = 2.5;
/** The provider's own wrapping and a margin. */
const RESERVE_TOKENS = 4000;
/** An image in the conversation, counted as about 2,400 tokens. */
const IMAGE_CHARS = 6000;
/** Below this, a cut message says too little to be worth sending. */
const LEAST_CUT_CHARS = 2000;
/** The phone's session block: the smallest window QuickMind routes to, less
 *  the answer's least room, the margin and ~16,000 tokens for the system prompt
 *  and the rest of the request's context. */
const SESSION_BUDGET_CHARS = Math.floor((UNLISTED_WINDOW - PREVIOUS_ROOM - RESERVE_TOKENS - 16000) * CHARS_PER_TOKEN);

function _len(content) {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    return content.reduce((n, p) => n + (p && p.type === 'text' && typeof p.text === 'string' ? p.text.length : IMAGE_CHARS), 0);
  }
  return String(content || '').length;
}

function _systemLen(systemPrompt) {
  return Array.isArray(systemPrompt)
    ? systemPrompt.reduce((n, t) => n + String(t || '').length, 0)
    : String(systemPrompt || '').length;
}

const leftOutNote = (n) => `(${n} earlier message${n === 1 ? '' : 's'} of this conversation ${n === 1 ? 'is' : 'are'} left out here: more than the model reads at once.)`;

/** A message too long for what is left, as its start and its end. */
function _cut(text, room) {
  const head = Math.floor(room * 0.2);
  const tail = room - head;
  return `${text.slice(0, head)}\n\n[… ${text.length - head - tail} characters of this message are left out here: more than the model reads at once …]\n\n${text.slice(-tail)}`;
}

/** The conversation, newest first whole, within `budget` characters. */
function _fit(history, budget) {
  let used = 0;
  let keepFrom = history.length;
  for (let i = history.length - 1; i >= 0; i--) {
    const n = _len(history[i].content);
    if (used + n > budget) break;
    used += n;
    keepFrom = i;
  }
  if (keepFrom === 0) return { kept: history, dropped: 0, cut: false };
  const kept = history.slice(keepFrom);
  let dropped = keepFrom;
  let cut = false;
  if (!kept.length) {
    // Not even the newest fits whole: its start and its end.
    const last = history[history.length - 1];
    const room = budget - leftOutNote(history.length).length - 200;
    if (typeof last.content === 'string' && room >= LEAST_CUT_CHARS) {
      kept.push({ ...last, content: _cut(last.content, room) });
      dropped = history.length - 1;
      cut = true;
    } else {
      dropped = history.length;
    }
  }
  return { kept, dropped, cut };
}

/** How many characters of conversation `model` can take beside the rest of
 *  the request (the system prompt and the turn being asked). */
function historyBudget(systemPrompt, current, model) {
  const tokens = windowFor(model) - PREVIOUS_ROOM - RESERVE_TOKENS;
  return Math.floor(tokens * CHARS_PER_TOKEN) - _systemLen(systemPrompt) - _len(current && current.content);
}

/**
 * Fit a follow-up to the model that answers it.
 *
 * @param {string|string[]} systemPrompt
 * @param {Array<{role, content}>} messages  OpenAI-format; the LAST is the turn
 *        being asked now, the ones before it the conversation so far
 * @param {string} model  the id the request runs on (OpenRouter's or the
 *        provider's own)
 * @returns {{ messages: Array, dropped: number, cut: boolean }}
 */
function fitHistory(systemPrompt, messages, model) {
  const all = Array.isArray(messages) ? messages : [];
  if (all.length < 2) return { messages: all, dropped: 0, cut: false };
  const current = all[all.length - 1];
  const { kept, dropped, cut } = _fit(all.slice(0, -1), historyBudget(systemPrompt, current, model));
  if (!dropped && !cut) return { messages: all, dropped: 0, cut: false };
  const out = dropped > 0 ? [{ role: 'user', content: leftOutNote(dropped) }, ...kept, current] : [...kept, current];
  return { messages: out, dropped, cut };
}

/**
 * The phone's saved-chat block (memory.formatSessionContext): its messages,
 * newest first whole, within SESSION_BUDGET_CHARS.
 * @returns {{ messages: Array, dropped: number, cut: boolean }}
 */
function fitSession(messages, budget = SESSION_BUDGET_CHARS) {
  const list = Array.isArray(messages) ? messages : [];
  const { kept, dropped, cut } = _fit(list, budget);
  return { messages: kept, dropped, cut };
}

module.exports = { fitHistory, fitSession, historyBudget, leftOutNote, CHARS_PER_TOKEN, SESSION_BUDGET_CHARS };
