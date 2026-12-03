'use strict';


const { TOKENS } = require('./config');
const MODEL_TABLE = require('./modelTable');

const PREVIOUS_ROOM = TOKENS.sonnetStream;

const UNLISTED_ROOM = 32768;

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

const UNLISTED_WINDOW = 128000;

function _bare(model) {
  const id = String(model || '').toLowerCase().replace(/^[^/]+\//, '');
  return id.startsWith('claude-') ? id.replace(/\./g, '-') : id;
}

function _brake() {
  const n = parseInt(process.env.ANSWER_MAX_TOKENS, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function windowFor(model) {
  const row = MODEL_TABLE.find(model);
  if (row && row.window) return row.window;
  const bare = _bare(model);
  const hit = MODEL_WINDOW.find(([re]) => re.test(bare));
  return hit ? hit[1] : UNLISTED_WINDOW;
}

function roomFor(model) {
  const row = MODEL_TABLE.find(model);
  const bare = _bare(model);
  const hit = row && row.room ? null : MODEL_ROOM.find(([re]) => re.test(bare));
  const own = row && row.room ? row.room : (hit ? hit[1] : UNLISTED_ROOM);
  const brake = _brake();
  return brake ? Math.min(own, brake) : own;
}

const _MAX_SAID = [
  /max_tokens:?\s*\d+\s*>\s*(\d{3,7}),?\s*which is the maximum allowed/i,
  /supports at most (\d{3,7}) (?:completion|output) tokens/i,
];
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

function roomAfterRefusal({ status, body, asked, rateLimit = false } = {}) {
  if (!Number.isFinite(asked) || asked <= PREVIOUS_ROOM) return null;
  const text = String(body || '');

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
