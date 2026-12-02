'use strict';


const { windowFor, PREVIOUS_ROOM, UNLISTED_WINDOW } = require('./answerRoom');

const CHARS_PER_TOKEN = 2.5;
const RESERVE_TOKENS = 4000;
const IMAGE_CHARS = 6000;
const LEAST_CUT_CHARS = 2000;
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

function _cut(text, room) {
  const head = Math.floor(room * 0.2);
  const tail = room - head;
  return `${text.slice(0, head)}\n\n[… ${text.length - head - tail} characters of this message are left out here: more than the model reads at once …]\n\n${text.slice(-tail)}`;
}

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

function historyBudget(systemPrompt, current, model) {
  const tokens = windowFor(model) - PREVIOUS_ROOM - RESERVE_TOKENS;
  return Math.floor(tokens * CHARS_PER_TOKEN) - _systemLen(systemPrompt) - _len(current && current.content);
}

function fitHistory(systemPrompt, messages, model) {
  const all = Array.isArray(messages) ? messages : [];
  if (all.length < 2) return { messages: all, dropped: 0, cut: false };
  const current = all[all.length - 1];
  const { kept, dropped, cut } = _fit(all.slice(0, -1), historyBudget(systemPrompt, current, model));
  if (!dropped && !cut) return { messages: all, dropped: 0, cut: false };
  const out = dropped > 0 ? [{ role: 'user', content: leftOutNote(dropped) }, ...kept, current] : [...kept, current];
  return { messages: out, dropped, cut };
}

function fitSession(messages, budget = SESSION_BUDGET_CHARS) {
  const list = Array.isArray(messages) ? messages : [];
  const { kept, dropped, cut } = _fit(list, budget);
  return { messages: kept, dropped, cut };
}

module.exports = { fitHistory, fitSession, historyBudget, leftOutNote, CHARS_PER_TOKEN, SESSION_BUDGET_CHARS };
