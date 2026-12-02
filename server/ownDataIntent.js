'use strict';


const NOUNS = String.raw`(?:scheduled\s+)?(?:tasks?|reminders?|notes?|to-?dos?)`;
const WORD = String.raw`[\w'-]+\s+`;

const OWN_DATA_RE = new RegExp([
  String.raw`\b(?:my|our)\s+(?:${WORD}){0,3}${NOUNS}\b`,
  String.raw`\b${NOUNS}\s+(?:do|did|have|that)\s+i\b`,
  String.raw`\b(?:do|did|have)\s+i\s+(?:got\s+)?(?:any\s+)?(?:${WORD}){0,2}${NOUNS}\b`,
  String.raw`\b(?:active|running|paused|scheduled|standing)\s+tasks?\b`,
  String.raw`\btasks?\s+(?:(?:are|is)\s+)?(?:running|active|paused|scheduled)\b`,
].join('|'), 'i');

function asksAboutOwnData(command) {
  return OWN_DATA_RE.test(String(command || '').slice(0, 500));
}

module.exports = { asksAboutOwnData };
