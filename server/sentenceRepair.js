'use strict';


const SENTENCE_OPENERS = new Set([
  'They', 'He', 'She', 'It', 'We', 'You',
  'This', 'That', 'These', 'Those', 'There', 'Then',
  'And', 'But', 'So', 'Or', 'Also', 'Plus', 'Still', 'Instead',
  'If', 'When', 'While', 'After', 'Before', 'Once', 'Because',
  'Now', 'Well', 'Anyway', 'However', 'Otherwise',
  'Maybe', 'Yeah', 'Yes', 'No', 'Okay', 'Ok',
  'Actually', 'Basically', 'Honestly', 'Obviously', 'Hopefully', 'Unfortunately',
]);

const ORPHAN_CAPITAL = /([a-z0-9,;:])(\s+)([A-Z][a-z']+)(\s+)([a-z])/g;

function repairSentenceBoundaries(text) {
  if (!text || !text.trim()) return text;
  return text.replace(ORPHAN_CAPITAL, (match, prev, gap1, word, gap2, next) => {
    if (!SENTENCE_OPENERS.has(word)) return match;
    const head = /[,;:]/.test(prev) ? '.' : `${prev}.`;
    return `${head}${gap1}${word}${gap2}${next}`;
  });
}

const CASUAL_CONNECTORS = /^(hey|hi|yo|okay|ok|yeah|yep|nah|nope|sure|well|so|man|bro|dude|alright|right|cool|nice|great|thanks|bye|anyway|also|plus|but)$/i;

function applyCasualPunctuation(text) {
  if (!text || !text.trim()) return text;
  const soften = (t) => t.replace(/(\b[\w']+)\.\s+([A-Z]\S*)/g, (match, before, after) => {
    if (!CASUAL_CONNECTORS.test(before)) return match;
    const lc = /^I('ll|'ve|'m|'d)?$/.test(after) ? after : after.toLowerCase();
    return `${before}, ${lc}`;
  });
  let softened = text;
  for (let i = 0; i < 4; i++) {
    const next = soften(softened);
    if (next === softened) break;
    softened = next;
  }
  const lastLine = softened.trim().split('\n').pop();
  if (/^\s*(?:\d{1,2}[.)]|[-•*])\s/.test(lastLine)) return softened.trim();
  return softened.replace(/\.\s*$/, '').trim();
}

module.exports = { repairSentenceBoundaries, applyCasualPunctuation, SENTENCE_OPENERS, CASUAL_CONNECTORS };
