'use strict';


const WHISPER_PROMPT_MAX_CHARS = 900;

const SKIP_WORDS = new Set([
  'The', 'This', 'That', 'These', 'Those', 'A', 'An',
  'In', 'On', 'At', 'By', 'For', 'With', 'From', 'To', 'Of',
  'And', 'Or', 'But', 'Not', 'Is', 'Are', 'Was', 'Were',
  'Be', 'Been', 'Being', 'Have', 'Has', 'Had', 'Do', 'Does', 'Did',
  'Will', 'Would', 'Could', 'Should', 'May', 'Might', 'Must', 'Shall',
  'I', 'We', 'You', 'He', 'She', 'It', 'They',
  'My', 'Our', 'Your', 'His', 'Her', 'Its', 'Their',
  'Me', 'Us', 'Him', 'Them',
  'Also', 'Just', 'Only', 'Very', 'More', 'Most', 'Some', 'Any', 'All',
  'No', 'Yes', 'True', 'False', 'Null', 'None', 'New', 'Old',
  'When', 'Where', 'Why', 'How', 'What', 'Which', 'Who', 'Whose',
  'Then', 'Now', 'Here', 'There', 'Always', 'Never',
  'First', 'Last', 'Next', 'Each', 'Every', 'Both',
  'User', 'Users', 'System', 'Data', 'File', 'Files',
]);

function extractProperNouns(text) {
  if (!text) return [];
  const found = new Set();
  const tokens = text.split(/\s+/);
  let prevWasSentenceEnd = true;

  for (const tok of tokens) {
    const word = tok.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '');
    if (!word || word.length < 2) {
      if (/[.!?]$/.test(tok)) prevWasSentenceEnd = true;
      continue;
    }

    const isAllCaps = /^[A-Z]{2,8}$/.test(word);
    const isTitleCase = /^[A-Z][a-z]/.test(word);
    const isCamelCase = /^[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*$/.test(word) ||
                        /^[A-Z][a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*$/.test(word);

    if (isAllCaps && !SKIP_WORDS.has(word)) {
      found.add(word);
    } else if (isTitleCase && !prevWasSentenceEnd && !SKIP_WORDS.has(word) && word.length > 2) {
      found.add(word);
    } else if (isCamelCase && word.length >= 4) {
      found.add(word);
    }

    prevWasSentenceEnd = /[.!?]$/.test(tok);
  }

  return [...found];
}

function buildTranscribeVocabulary({
  dictionaryWords = [],
  preferenceTexts = [],
  narrativeTexts = [],
  appContext = '',
  maxKeywords = 100,
  boostDictionary = 2,
  boostPreferences = 1.5,
  boostNarratives = 1,
} = {}) {
  const seenLower = new Set();

  function addWord(word) {
    const w = word.trim();
    if (!w || w.length < 2) return null;
    const key = w.toLowerCase();
    if (seenLower.has(key)) return null;
    seenLower.add(key);
    return w;
  }

  const tier1 = [];
  const tier2 = [];
  const tier3 = [];
  const tier4 = [];

  for (const w of dictionaryWords) {
    const added = addWord(w);
    if (added) tier1.push({ word: added, boost: boostDictionary });
  }

  for (const pref of preferenceTexts) {
    for (const noun of extractProperNouns(pref)) {
      const added = addWord(noun);
      if (added) tier2.push({ word: added, boost: boostPreferences });
    }
  }

  for (const narr of narrativeTexts) {
    const nouns = extractProperNouns(narr);
    for (const noun of nouns) {
      const added = addWord(noun);
      if (added) tier3.push({ word: added, boost: boostNarratives });
    }
  }

  if (appContext && appContext.trim()) {
    for (const name of appContext.split(/[,;]+/)) {
      const trimmed = name.trim();
      if (!trimmed) continue;
      const added = addWord(trimmed);
      if (added) tier4.push({ word: added, boost: boostPreferences });
    }
  }

  const mandatory = [...tier1, ...tier2, ...tier4];
  const totalBudget = maxKeywords - mandatory.length;
  const narrativeSlice = tier3.slice(0, Math.max(0, totalBudget));
  const allEntries = [...mandatory, ...narrativeSlice].slice(0, Math.max(0, maxKeywords));

  const keywords = allEntries.map(({ word, boost }) => `${word}:${boost}`);

  let promptString = '';
  for (const { word } of allEntries) {
    const sep = promptString ? ', ' : '';
    if ((promptString + sep + word).length > WHISPER_PROMPT_MAX_CHARS) break;
    promptString += sep + word;
  }

  return { keywords, promptString };
}

function stripKeywordBoost(kw) {
  return String(kw).replace(/:\d+(\.\d+)?$/, '');
}

module.exports = {
  buildTranscribeVocabulary,
  extractProperNouns,
  stripKeywordBoost,
  WHISPER_PROMPT_MAX_CHARS,
};
