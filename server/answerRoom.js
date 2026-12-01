'use strict';

/**
 * answerRoom.js — how long one streamed answer may be (2026-11-09).
 *
 * Every streamed answer had 8,192 tokens (TOKENS.sonnetStream), about 6,000
 * words, on every path, and stopped there; ADR 0045 made that say so, with
 * Continue. Then: "remove those limits … and keep it like that", and "it's not
 * just open router, even when adding API keys like the enterprise server". So a
 * streamed answer now has the room its MODEL has: the most it writes in one
 * answer, on QuickMind's key and on every key a person or a company adds
 * (OpenRouter, Anthropic, OpenAI). Nothing of ours is in between. Past a
 * model's own maximum the answer is cut as before, and Continue picks it up.
 *
 * The maximums are each provider's own number: Claude's from Anthropic's model
 * catalog (128K for the 4.6 line and later, 64K for Haiku 4.5), the others
 * from LiteLLM's catalog of provider limits (read 2026-11-09): GPT-6.1 Terra
 * and GPT-6 Luna 128,000, GPT-4o 16,384, Gemini 2.5 65,535 (Vertex's figure, a
 * token under AI Studio's, since OpenRouter may send it to either), Gemini 3
 * 65,536, Sonar 128,000. gpt-oss-120b runs on the fast providers first
 * (Cerebras), whose 32,768 is the lowest that serves it. A model not listed
 * gets UNLISTED_ROOM.
 *
 * WHEN A PROVIDER WILL NOT TAKE THAT MUCH. Room is asked for before a word is
 * written, and some providers weigh it then: OpenRouter refuses a request its
 * key's credit could not pay for at full length ("can only afford N"), a host
 * may serve a model with less than its maker's maximum, and Anthropic's and
 * OpenAI's rate limits can count the whole maximum against a small account.
 * `roomAfterRefusal` reads such a refusal, and the request goes once more
 * asking for what it can have, and never for less than every answer had before
 * (PREVIOUS_ROOM): no key or path is worse off than it was.
 *
 * ANSWER_MAX_TOKENS (unset) is an operator's brake, not a limit anyone has: a
 * number there caps every streamed answer, for a day when spend runs away.
 */

const { TOKENS } = require('./config');

/** What every streamed answer had before, and the least a retry asks for. */
const PREVIOUS_ROOM = TOKENS.sonnetStream;

/** A model the table does not know. */
const UNLISTED_ROOM = 32768;

// [pattern on the bare model id, the most it writes in one answer]
const MODEL_ROOM = [
  [/^claude-haiku-4-5/, 64000],
  [/^claude-(opus|sonnet)-4-5/, 64000],
  [/^claude-(fable|mythos|opus|sonnet|haiku)-(4-[6-9]|[5-9])/, 128000],
  [/^gpt-4o/, 16384],
  [/^gpt-4\.1/, 32768],
  [/^gpt-[56]/, 128000],
  [/^gpt-oss/, 32768],
  [/^gemini-2\.5/, 65535],
  [/^gemini-[3-9]/, 65536],
  [/^sonar/, 128000],
];

// [pattern on the bare model id, how much it reads in one request (tokens):
// its context window]. Claude's from Anthropic's catalog (1M on the 4.6 line
// and later, 200K on Haiku 4.5), the others from LiteLLM's (read 2026-11-09):
// GPT-6.1 Terra and GPT-6 Luna 922,000, GPT-4o 128,000, gpt-oss-120b 131,072
// (Cerebras and Groq), Gemini 1,048,576, Sonar 128,000. What a follow-up's
// conversation is fitted to (historyFit.js).
const MODEL_WINDOW = [
  [/^claude-haiku-4-5/, 200000],
  [/^claude-(opus|sonnet)-4-5/, 200000],
  [/^claude-(fable|mythos|opus|sonnet|haiku)-(4-[6-9]|[5-9])/, 1000000],
  [/^gpt-4o/, 128000],
  [/^gpt-4\.1/, 1000000],
  [/^gpt-[56]/, 922000],
  [/^gpt-oss/, 131072],
  [/^gemini-/, 1048576],
  [/^sonar/, 128000],
];

/** A model the window table does not know: the smallest any routed model has. */
const UNLISTED_WINDOW = 128000;

/** The id as the table reads it: no provider prefix, lower case, and Claude's
 *  version dotted or dashed alike (OpenRouter writes claude-opus-5.5,
 *  Anthropic's API claude-opus-5-5). */
function _bare(model) {
  const id = String(model || '').toLowerCase().replace(/^[^/]+\//, '');
  return id.startsWith('claude-') ? id.replace(/\./g, '-') : id;
}

function _brake() {
  const n = parseInt(process.env.ANSWER_MAX_TOKENS, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** How many tokens `model` reads in one request: its context window. */
function windowFor(model) {
  const bare = _bare(model);
  const hit = MODEL_WINDOW.find(([re]) => re.test(bare));
  return hit ? hit[1] : UNLISTED_WINDOW;
}

/** The room one streamed answer on `model` asks for: the model's own maximum. */
function roomFor(model) {
  const bare = _bare(model);
  const hit = MODEL_ROOM.find(([re]) => re.test(bare));
  const own = hit ? hit[1] : UNLISTED_ROOM;
  const brake = _brake();
  return brake ? Math.min(own, brake) : own;
}

// The model's own maximum, said in its refusal: "max_tokens: 128000 > 64000,
// which is the maximum allowed number of output tokens for …" (Anthropic),
// "This model supports at most 16384 completion tokens" (OpenAI).
const _MAX_SAID = [
  /max_tokens:?\s*\d+\s*>\s*(\d{3,7}),?\s*which is the maximum allowed/i,
  /supports at most (\d{3,7}) (?:completion|output) tokens/i,
];
// The request and its room together pass the model's window, so the room is
// what is left: "input length and `max_tokens` exceed context limit: 188240 +
// 21333 > 200000" (Anthropic); "maximum context length is 200000 tokens.
// However, you requested about 250000 tokens (242000 of text input, 8000 in the
// output)" (OpenRouter); "… (12000 in the messages, 128000 in the completion)"
// (OpenAI).
function _windowLeft(text) {
  let m = text.match(/exceed context limit:?\s*(\d+)\s*\+\s*\d+\s*>\s*(\d+)/i);
  if (m) return { input: +m[1], window: +m[2] };
  const win = text.match(/maximum context length is (\d+)/i);
  if (!win) return null;
  m = text.match(/\((\d+) of text input(?:, (\d+) of tool input)?(?:, (\d+) of image input)?/i)
    || text.match(/\((\d+) in the messages/i);
  if (!m) return null;
  return { input: (+m[1]) + (+m[2] || 0) + (+m[3] || 0), window: +win[1] };
}
const _ABOUT_ROOM = /max_tokens|max_completion_tokens|max_output_tokens|output tokens|completion tokens/i;
const _AFFORD = /can only afford (\d+)/i;
const _OUT_OF_MONEY = /insufficient_quota|billing|spend_limit|credit_balance|out of credit/i;

/**
 * The room to ask for once more after a refusal at the start of an answer, or
 * null when the refusal is not about room. Never less than answers had before
 * (PREVIOUS_ROOM), except where the model itself says its maximum is lower: a
 * request the old room would also have failed fails the same way, and goes on
 * to whatever handles that (a key's code, the long-context model).
 *
 * @param {object} r
 * @param {number} r.status    the HTTP status of the refusal
 * @param {string} r.body      its text
 * @param {number} r.asked     the room the refused request asked for
 * @param {boolean} [r.rateLimit]  a 429 may be about room (Anthropic and OpenAI
 *        weigh the maximum against an account's per-minute limit); OpenRouter's
 *        own 429s are not
 */
function roomAfterRefusal({ status, body, asked, rateLimit = false } = {}) {
  if (!Number.isFinite(asked) || asked <= PREVIOUS_ROOM) return null;
  const text = String(body || '');

  // A key's credit covers less than the whole room.
  const afford = text.match(_AFFORD);
  if (afford) {
    const n = parseInt(afford[1], 10);
    if (!(n < asked)) return null;
    return Math.max(n, PREVIOUS_ROOM);
  }

  if (status === 429) {
    if (!rateLimit || _OUT_OF_MONEY.test(text)) return null;
    return PREVIOUS_ROOM;
  }

  if (status !== 400 && status !== 404 && status !== 413 && status !== 422) return null;

  // The request and the room together pass the window: the room is what is
  // left of it (a margin for the provider's own count), if that is at least the
  // old room. Less, and the old request would have failed the same way.
  const w = _windowLeft(text);
  if (w) {
    const left = w.window - w.input - Math.max(256, Math.ceil(w.window * 0.01));
    return left >= PREVIOUS_ROOM && left < asked ? left : null;
  }

  if (!_ABOUT_ROOM.test(text)) return null;
  for (const re of _MAX_SAID) {
    const m = text.match(re);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > 0 && n < asked) return n;
    }
  }
  return PREVIOUS_ROOM;
}

module.exports = { roomFor, roomAfterRefusal, windowFor, PREVIOUS_ROOM, UNLISTED_ROOM, UNLISTED_WINDOW, MODEL_ROOM, MODEL_WINDOW };
