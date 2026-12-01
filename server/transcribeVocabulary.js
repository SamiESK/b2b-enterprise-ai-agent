'use strict';

/**
 * transcribeVocabulary.js — Build a keyword list for Deepgram transcription vocabulary biasing.
 *
 * Deepgram keywords accept a `:boost` suffix (e.g. "pgvector:2") where higher numbers
 * produce stronger bias. This is more precise than Whisper's text prompt approach.
 *
 * Vocabulary sources — in priority order (lower tiers truncated first to fit the cap):
 *   Tier 1 (boost 2.0) — User's custom dictionary words: explicit corrections, highest priority
 *   Tier 2 (boost 1.5) — Proper nouns extracted from pinned preference memories
 *   Tier 3 (boost 1.0) — Proper nouns mined from recent narrative memories (truncated first)
 *   Tier 4 (boost 1.5) — App names from active app context
 *
 * The assembled list is hard-capped at maxKeywords (Deepgram rejects more); tier
 * order determines which keywords survive when the total exceeds the cap.
 *
 * Hard limits:
 *   - Deepgram accepts ~100 keywords per request (configurable via TRANSCRIBE_MAX_KEYWORDS)
 *   - Whisper fallback prompt string: ~900 chars (WHISPER_PROMPT_MAX_CHARS)
 *
 * DECISION: The task spec called for a Whisper prompt string. Since the server uses Deepgram,
 * we use Deepgram's keywords array with boost weights instead. The promptString is still
 * generated for logging and for any Whisper fallback path that may be added in future.
 */

const WHISPER_PROMPT_MAX_CHARS = 900;

// Common English words that are capitalized but are NOT proper nouns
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

/**
 * Extract proper nouns and technical identifiers from a text string.
 *
 * Captures:
 *   - ALL-CAPS abbreviations 2–8 chars not at sentence start (BLE, API, HNSW)
 *   - Title-case words mid-sentence not in SKIP_WORDS (QuickMind, Electron)
 *   - camelCase / mixed-case technical identifiers ≥4 chars (userId, appContext, pgvector)
 *
 * @param {string} text
 * @returns {string[]} deduplicated proper noun candidates
 */
function extractProperNouns(text) {
  if (!text) return [];
  const found = new Set();
  const tokens = text.split(/\s+/);
  let prevWasSentenceEnd = true; // treat first word as sentence-start

  for (const tok of tokens) {
    // Strip surrounding punctuation for analysis, but keep token for sentence-end detection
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
      // ALL-CAPS: include regardless of position (BLE, HNSW, API always relevant)
      found.add(word);
    } else if (isTitleCase && !prevWasSentenceEnd && !SKIP_WORDS.has(word) && word.length > 2) {
      // Title-case mid-sentence: proper noun candidate
      found.add(word);
    } else if (isCamelCase && word.length >= 4) {
      // camelCase technical identifier
      found.add(word);
    }

    prevWasSentenceEnd = /[.!?]$/.test(tok);
  }

  return [...found];
}

/**
 * Build the vocabulary keyword list for a Deepgram transcription request.
 *
 * @param {object} opts
 * @param {string[]} opts.dictionaryWords   User's custom dictionary (Tier 1, boost 2.0)
 * @param {string[]} opts.preferenceTexts   Preference memory strings (Tier 2, boost 1.5)
 * @param {string[]} opts.narrativeTexts    Narrative strings, most-recent first (Tier 3, boost 1.0)
 * @param {string}   opts.appContext        Active app name(s) (Tier 4, boost 1.5)
 * @param {number}   opts.maxKeywords       Hard cap on returned keywords (default 100)
 * @param {number}   opts.boostDictionary   Boost for dictionary words (default 2)
 * @param {number}   opts.boostPreferences  Boost for preference proper nouns (default 1.5)
 * @param {number}   opts.boostNarratives   Boost for narrative proper nouns (default 1)
 *
 * @returns {{ keywords: string[], promptString: string }}
 *   keywords:     Deepgram-formatted array with boost suffixes e.g. ["BLE:2", "pgvector:1.5"]
 *   promptString: Comma-separated plain string for Whisper fallback / logging (max ~900 chars)
 */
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
  const seenLower = new Set(); // case-insensitive dedup

  // Returns the word if unseen, null if duplicate
  function addWord(word) {
    const w = word.trim();
    if (!w || w.length < 2) return null;
    const key = w.toLowerCase();
    if (seenLower.has(key)) return null;
    seenLower.add(key);
    return w;
  }

  const tier1 = []; // dictionary — never truncated
  const tier2 = []; // preference nouns — never truncated
  const tier3 = []; // narrative nouns — truncated first (oldest removed first)
  const tier4 = []; // app names — never truncated

  // Tier 1: dictionary words (exact spellings, highest boost)
  for (const w of dictionaryWords) {
    const added = addWord(w);
    if (added) tier1.push({ word: added, boost: boostDictionary });
  }

  // Tier 2: proper nouns from preferences (stable, high-value)
  for (const pref of preferenceTexts) {
    for (const noun of extractProperNouns(pref)) {
      const added = addWord(noun);
      if (added) tier2.push({ word: added, boost: boostPreferences });
    }
  }

  // Tier 3: proper nouns from narratives (most-recent first)
  // narrativeTexts[0] is most recent → we push all, then truncate from the END when needed
  for (const narr of narrativeTexts) {
    const nouns = extractProperNouns(narr);
    for (const noun of nouns) {
      const added = addWord(noun);
      if (added) tier3.push({ word: added, boost: boostNarratives });
    }
  }

  // Tier 4: app context (split on commas/semicolons)
  if (appContext && appContext.trim()) {
    for (const name of appContext.split(/[,;]+/)) {
      const trimmed = name.trim();
      if (!trimmed) continue;
      const added = addWord(trimmed);
      if (added) tier4.push({ word: added, boost: boostPreferences });
    }
  }

  // Assemble: mandatory tiers first, then narrative tier (truncated to fit cap).
  const mandatory = [...tier1, ...tier2, ...tier4];
  const totalBudget = maxKeywords - mandatory.length;
  // Take as many narrative keywords as fit, preserving most-recent (front of tier3)
  const narrativeSlice = tier3.slice(0, Math.max(0, totalBudget));
  // Hard cap: Deepgram rejects requests with more than maxKeywords keyterms, so the
  // final list must never exceed the cap even when the mandatory tiers alone exceed
  // it. Tier order (dictionary → preferences → app → narratives) means the highest-
  // priority words survive truncation.
  const allEntries = [...mandatory, ...narrativeSlice].slice(0, Math.max(0, maxKeywords));

  // Build Deepgram keywords array: "word:boost"
  const keywords = allEntries.map(({ word, boost }) => `${word}:${boost}`);

  // Build Whisper-compatible prompt string for logging / fallback (comma-separated plain words)
  let promptString = '';
  for (const { word } of allEntries) {
    const sep = promptString ? ', ' : '';
    if ((promptString + sep + word).length > WHISPER_PROMPT_MAX_CHARS) break;
    promptString += sep + word;
  }

  return { keywords, promptString };
}

/**
 * Strip the ':boost' suffix from a keyword (e.g. "Waseem:2" → "Waseem").
 *
 * The keywords array uses Nova-2 `keywords` wire format, where ':N' is a boost
 * intensifier. Nova-3's `keyterm` parameter takes PLAIN terms — sending
 * "Waseem:2" as a keyterm asks Deepgram to listen for the literal string
 * "Waseem:2", silently breaking dictionary biasing. Callers building a Nova-3
 * request must pass every keyword through this first.
 */
function stripKeywordBoost(kw) {
  return String(kw).replace(/:\d+(\.\d+)?$/, '');
}

module.exports = {
  buildTranscribeVocabulary,
  extractProperNouns,
  stripKeywordBoost,
  WHISPER_PROMPT_MAX_CHARS,
};
