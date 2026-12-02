'use strict';


const CUE_PHRASES = [
  'no wait', 'wait no', 'wait', 'hold on',
  'i mean', 'i meant', 'i said',
  'scratch that', 'scratch all that', 'delete that', 'strike that', 'make that', 'change that',
  'or rather', 'rather', 'or actually', 'actually no', 'no actually', 'actually',
  'sorry', 'my bad', 'correction', 'let me rephrase', 'let me try that again',
  'never mind', 'nevermind', 'forget that', 'forget it', 'forget what i said',
  'not that', 'no no', 'nope', 'instead',
  'you know what',
];
const _cueRe = new RegExp(`\\b(?:${CUE_PHRASES.map(p => p.replace(/\s+/g, '\\s+')).join('|')})\\b`, 'i');

const _standaloneNoRe = /(?:^|[,.;:!?—–-])\s*no\s*(?:[,.;:!?—–-]|$)/i;

const DAY = '(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thurs|fri|sat|sun)';
const TIME = "(?:\\d{1,2}(?::\\d{2})?\\s*(?:am|pm|a\\.m\\.|p\\.m\\.|o'clock)?|noon|midnight)";
const GAP = (max) => `(?:(?!\\b(?:and|or|to|through|thru|till|until|between|nor|then)\\b)[^.!?]){0,${max}}?`;
const _twoDaysRe = new RegExp(`\\b${DAY}\\b${GAP(40)}\\b${DAY}\\b`, 'i');
const _twoTimesRe = new RegExp(`\\b(?:at|around|by)\\s+${TIME}\\b${GAP(30)}\\b(?:at|around|by)?\\s*${TIME}\\b`, 'i');

function normalise(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9'\s]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function hasSelfCorrectionCue(rawText) {
  if (!rawText) return false;
  const norm = normalise(rawText);
  if (_cueRe.test(norm)) return true;
  if (_standaloneNoRe.test(rawText)) return true;
  if (_twoDaysRe.test(norm)) return true;
  if (_twoTimesRe.test(norm)) return true;
  return false;
}

const LIST_PHRASES = /\b(?:firstly|secondly|thirdly|lastly|bullet(?: points?)?|the following|a list of|(?:a )?(?:couple|few|number) of (?:things|items|points|issues|steps|reasons|questions)|things (?:i|we|you|they) (?:still )?(?:need|have|want|should)|here(?:'?s| is| are) (?:what|the)|(?:step|point|item|number) (?:one|1))\b/i;
const NUM_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const _listMarkerRe = new RegExp(
  `(?:^|[.!?;:,\\n]\\s*|\\b(?:and|then|also|plus|or|number|step|point|item)\\s+)(\\d{1,2}(?:st|nd|rd|th)?|${NUM_WORDS.join('|')})(?=[\\s,.:;)]|$)(?!\\s+of\\b)`,
  'gi'
);

function _countsOff(text) {
  let next = 1;
  for (const m of String(text).matchAll(_listMarkerRe)) {
    const tok = m[1].toLowerCase();
    const n = /^\d/.test(tok) ? parseInt(tok, 10) : NUM_WORDS.indexOf(tok) + 1;
    if (n === next && ++next > 2) return true;
  }
  return false;
}

function hasListCue(text) {
  if (!text) return false;
  return LIST_PHRASES.test(String(text)) || _countsOff(text);
}

module.exports = { hasSelfCorrectionCue, hasListCue, CUE_PHRASES, normalise };
