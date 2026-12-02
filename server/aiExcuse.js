'use strict';


const SUBJECT = String.raw`\b(?:AI|assistant|QuickMind|the model)\b`;
const SOMEONE_ELSE = String.raw`\b(?:user|who|whom|whose|which|he|she|they|we)\b`;
const CANNOT = String.raw`\b(?:unable|could\s*not|couldn't|can\s*not|cannot|can't|not\s+able|no\s+access|not\s+(?:permitted|allowed)|(?:did|does|do)\s+not\s+(?:permit|allow)|declined|refused|lack(?:ed|s)?\s+(?:access|the\s+ability))\b`;
const AI_CANNOT = new RegExp(`${SUBJECT}(?:(?!${SOMEONE_ELSE})[^.!?])*?${CANNOT}`, 'i');
const ABOUT_ACCESS = /\b(?:read|reading|access|accessible|see|view|extract|determine|identify|find|fulfil+|retrieve|open|private|privacy|permission|permit|functionalit\w*|capabilit\w*|limitation\w*)\b/i;
const INABILITY = /\binability\s+to\s+(?:access|read|see|view|open)\b/i;

const STAMP = /^\([^)]{1,40}\)\s+/;

function isAiExcuse(sentence) {
  const s = String(sentence || '');
  return (AI_CANNOT.test(s) && ABOUT_ACCESS.test(s)) || INABILITY.test(s);
}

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

function memoriesWithoutAiExcuses(list) {
  return (list || []).map((m) => (typeof m === 'string' ? withoutAiExcuses(m) : m)).filter((m) => m !== '');
}

module.exports = { isAiExcuse, withoutAiExcuses, memoriesWithoutAiExcuses };
