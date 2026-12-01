'use strict';

const crypto = require('crypto');
const { VoyageAIClient } = require('voyageai');
const logger = require('./logger');
const { MODELS, TOKENS, AI, PROMPTS, TIMEOUTS, COMMAND_CORRECTION, OPENROUTER, isPremiumModel } = require('./config');
const { backgroundCompletionWithMessages } = require('./llmClient');
const { client: redisClient } = require('./redis');
const { pool } = require('./db');

// ── Dictation training data logging ──────────────────────────────────────────
// Fire-and-forget — never blocks the response. Failures are swallowed silently.
function logDictationPair({ userId, rawText, cleanedText, appContext, fieldContext, confidence, wordCount, skippedLlm, modelUsed, path }) {
  pool.query(
    `INSERT INTO dictation_pairs (user_id, raw_text, cleaned_text, app_context, field_context, confidence, word_count, skipped_llm, model_used, cleanup_path)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [userId || null, rawText, cleanedText, appContext || null, fieldContext || null, confidence ?? null, wordCount ?? null, skippedLlm ?? false, modelUsed || null, path || null]
  ).catch(err => logger.error('dictation-log', `Failed to log pair: ${err.message}`));
}

// Rejects after ms — used to prevent Voyage hanging on TCP half-open
function embeddingTimeout(ms) {
  return new Promise((_, reject) =>
    setTimeout(() => reject(new Error(`Embedding timed out after ${ms}ms`)), ms)
  );
}

// Retry helper for Voyage AI — mirrors the retry pattern in openrouterClient.js
function isVoyageRetryable(err) {
  return err?.status === 429 || err?.status === 503
    || (err?.message || '').toLowerCase().includes('rate limit')
    || (err?.message || '').toLowerCase().includes('overload');
}

async function voyageSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Voyage AI singleton — used for embeddings (voyage-large-2, 1536 dims)
// Anthropic-backed embedding provider, designed to pair with Claude.
let _voyageClient = null;
function getVoyageClient() {
  if (!_voyageClient) {
    const apiKey = process.env.VOYAGE_API_KEY;
    if (!apiKey) {
      logger.error('voyage', 'No API key found. Set VOYAGE_API_KEY for embeddings support.');
      throw new Error('Voyage AI API key not configured.');
    }
    _voyageClient = new VoyageAIClient({ apiKey });
    logger.info('voyage', 'Client initialized for embeddings (voyage-large-2).');
  }
  return _voyageClient;
}

// ── Audio transcription ───────────────────────────────────────────────────────

/**
 * Transcribe audio using Deepgram Nova-3 (primary).
 *
 * Deepgram Nova-3 advantages:
 *   - ~100-200ms latency (vs 300-400ms Groq Whisper)
 *   - Built-in smart_format: auto-punctuation, capitalization, number formatting
 *   - Built-in filler word removal (no separate LLM cleanup needed)
 *   - Better accuracy on conversational speech, accents, proper nouns
 *
 * @param {Buffer} buffer  Raw audio bytes
 * @param {string} mimetype  MIME type (e.g. 'audio/webm;codecs=opus')
 * @param {object} opts  { prompt, smartFormat, keywords }
 * @returns {Promise<{ text: string, provider: string }>}
 */
async function transcribeAudio(buffer, mimetype, opts = {}) {
  const https = require('https');
  const deepgramKey = process.env.DEEPGRAM_API_KEY;
  if (!deepgramKey) throw new Error('DEEPGRAM_API_KEY not configured');

  // Normalize mimeType
  const raw = (mimetype || '').toLowerCase().split(';')[0].trim();
  const ext = raw.includes('webm') ? 'webm'
    : raw.includes('mp4')  ? 'mp4'
    : raw.includes('ogg')  ? 'ogg'
    : raw.includes('wav')  ? 'wav'
    : raw.includes('mp3')  ? 'mp3'
    : 'webm';
  const contentType = `audio/${ext}`;
  const model = MODELS.deepgram || 'nova-3';
  const smartFormat = opts.smartFormat !== false;

  const params = new URLSearchParams({
    model,
    language: process.env.DEEPGRAM_LANGUAGE || 'en',
    smart_format: smartFormat.toString(),
    punctuate: 'true',
    filler_words: 'false',
    diarize: 'false',
    numerals: 'true',
  });

  if (opts.keywords && opts.keywords.length > 0) {
    // Nova-3 uses 'keyterm' (plain terms, no boost suffix); Nova-2 uses
    // 'keywords' (supports the ':boost' intensifier the array already carries).
    const { stripKeywordBoost } = require('./transcribeVocabulary');
    const isKeyterm = model.startsWith('nova-3');
    opts.keywords.slice(0, 50).forEach(kw =>
      params.append(isKeyterm ? 'keyterm' : 'keywords', isKeyterm ? stripKeywordBoost(kw) : kw));
  }

  logger.info('transcribe', `Deepgram ${model} (${contentType}, ${buffer.length} bytes)`);

  const { text, confidence, durationSeconds } = await new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.deepgram.com',
      path: `/v1/listen?${params.toString()}`,
      method: 'POST',
      headers: {
        'Authorization': `Token ${deepgramKey}`,
        'Content-Type': contentType,
        'Content-Length': buffer.length,
      },
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(body);
          if (json.err_code) {
            reject(new Error(`Deepgram error ${json.err_code}: ${json.err_msg || 'unknown'}`));
            return;
          }
          const alt = json?.results?.channels?.[0]?.alternatives?.[0];
          const transcript = (alt?.transcript || '').trim();
          const confidence = typeof alt?.confidence === 'number' ? alt.confidence : 1;
          // Deepgram reports the billed audio length in metadata.duration (seconds).
          const durationSeconds = typeof json?.metadata?.duration === 'number' ? json.metadata.duration : 0;
          resolve({ text: transcript, confidence, durationSeconds });
        } catch (e) {
          reject(new Error(`Deepgram parse error: ${e.message}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('Deepgram request timed out')); });
    req.write(buffer);
    req.end();
  });

  const preview = (text || '').substring(0, 60);
  logger.info('transcribe', `Done (confidence ${confidence.toFixed(2)}): "${preview}${text.length > 60 ? '...' : ''}"`);
  return { text, confidence, durationSeconds };
}

// ── Dictation pre-processing — filler removal only ───────────────────────────
//
// Philosophy: the cleanup model (Groq / Haiku) infers ALL punctuation, paragraph
// breaks, and structural formatting from natural speech. Users should never have
// to speak commands like "period," "comma," or "new paragraph" — that's dated
// and annoying. This preprocessing step only strips obvious filler sounds so
// the LLM doesn't have to work around them.

const _FILLER_RE = /\b(?:uh+|um+|erm+|err|hmm+|hm)\b[,\s]*/gi;

function removeFillers(text) {
  return text.replace(_FILLER_RE, '').replace(/[ \t]{2,}/g, ' ').trim();
}

// ── Deterministic stutter / immediate-repeat collapse ────────────────────────
// Runs on BOTH paths (including the fast path) at ~0ms. Only collapses immediate
// duplicates of common function words/pronouns that are virtually never doubled
// legitimately ("I I", "the the", "to to"). Deliberately conservative — content
// words (had, that, very, really, no…) are left alone so we never mangle meaning.
const _STUTTER_WORDS = new Set([
  'i', 'the', 'a', 'an', 'to', 'and', 'of', 'in', 'it', 'we', 'you',
  'my', 'he', 'she', 'they', 'is', 'on', 'at', 'for', 'this',
]);
const _DISFLUENCY_ENABLED = process.env.DICTATION_DISFLUENCY_ENABLED !== 'false';

function collapseDisfluencies(text) {
  if (!_DISFLUENCY_ENABLED || !text) return text;
  // Collapse "word word" → "word" for safe function words (case-insensitive),
  // repeatedly so triple stutters ("the the the") fully collapse.
  let out = text;
  let prev;
  do {
    prev = out;
    out = out.replace(/\b([A-Za-z']+)(\s+)(\1)\b/gi, (m, w, _sp, _w2) => {
      return _STUTTER_WORDS.has(w.toLowerCase()) ? w : m;
    });
  } while (out !== prev);
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

// ── Deterministic repeated-phrase (false-start restart) collapse ──────────────
// Catches the common spoken pattern where someone restarts a phrase verbatim:
//   "so I was thinking um I was thinking of going" → "so I was thinking of going"
//   "can you send the can you send the report"     → "can you send the report"
// Single-word repeats are left to collapseDisfluencies (which is conservative on
// purpose); this only collapses ADJACENT repeats of 2–6 real words, dropping the
// first copy and keeping the second (which leads into the continuation). It runs
// at ~0ms on every path. Compared case-insensitively, ignoring surrounding
// punctuation, but never across a hard sentence boundary (./!/?) — a full stop
// between the copies signals an intentional restatement, not a restart.
const _REPEAT_PHRASE_ENABLED = process.env.DICTATION_REPEAT_PHRASE_ENABLED !== 'false';
const _REPEAT_PHRASE_MAX_WORDS = 6;

function collapseRepeatedPhrases(text) {
  if (!_REPEAT_PHRASE_ENABLED || !text) return text;
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length < 4) return text;
  // Normalized comparison key per token: lowercased, stripped of leading/trailing
  // punctuation ("thinking," → "thinking"). Empty for pure-punctuation tokens.
  const norm = tokens.map(t => t.toLowerCase().replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, ''));
  const keep = new Array(tokens.length).fill(true);

  let i = 0;
  while (i < tokens.length) {
    let collapsed = false;
    const maxLen = Math.min(_REPEAT_PHRASE_MAX_WORDS, Math.floor((tokens.length - i) / 2));
    for (let len = maxLen; len >= 2; len--) {
      let match = true;
      let realWords = 0;
      for (let k = 0; k < len; k++) {
        const a = norm[i + k], b = norm[i + len + k];
        if (a !== b || !a) { match = false; break; }
        realWords++;
      }
      // Don't collapse across a hard sentence boundary in the first copy.
      if (match && realWords >= 2 && !/[.!?]$/.test(tokens[i + len - 1])) {
        for (let k = 0; k < len; k++) keep[i + k] = false; // drop the first copy
        i += len;                                          // resume at the kept copy
        collapsed = true;
        break;
      }
    }
    if (!collapsed) i++;
  }

  const out = tokens.filter((_, idx) => keep[idx]).join(' ');
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

// ── Deterministic repeated-filler-cluster collapse ───────────────────────────
// Collapses a curated set of filler/hedge words repeated back-to-back (with or
// without commas between them) down to a single copy: "like, like, like" →
// "like", "basically basically" → "basically". Deduping (never deleting the
// last copy) means it's safe even on the rare word that carries meaning, and the
// curated list avoids touching emphatic repeats like "no no no" / "very very".
// Standalone single fillers are left for the LLM/hedge logic to judge.
const _CLUSTER_FILLER_RE = /\b(like|basically|literally|actually|seriously|honestly|obviously|anyway|right|well|so)\b(?:\s*,?\s*\1\b)+/gi;

function collapseFillerClusters(text) {
  if (!text) return text;
  return text.replace(_CLUSTER_FILLER_RE, '$1').replace(/[ \t]{2,}/g, ' ').trim();
}

// ── Spoken "one" mis-formatted as the digit 1 ────────────────────────────────
// Deepgram's smart_format turns the spoken word "one" into "1" even when it's
// used as a pronoun, not a quantity ("the 1 I'm using" → "the one I'm using").
// Convert it back ONLY in clear word contexts — a determiner/quantifier directly
// before it, or the "one by/on one" idioms — so real counts ("page 1", "1 ticket
// left", "step 1 of 3") are untouched.
const _ONE_WORD_RE = /\b(the|this|that|which|another|each|every|any|no|only|other|same|right|wrong|next|last|new|old) 1\b/gi;
function fixSpokenOne(text) {
  if (!text) return text;
  return text
    .replace(_ONE_WORD_RE, '$1 one')
    .replace(/\b1 by 1\b/gi, 'one by one')
    .replace(/\b1 on 1\b/gi, 'one on one');
}

// ── Dictionary-driven term casing ────────────────────────────────────────────
// Enforces exact casing for terms the user actually uses, sourced ENTIRELY from
// their dictionary (explicit + auto-learned). There is no built-in acronym list:
// the LLM cleanup path already cases common acronyms/product names using world
// knowledge and context (so "REST API" not "take a REST"), and the dictionary —
// which also biases Deepgram via keyterms so the casing is often correct at the
// source — covers personal/rare terms and grows automatically from corrections.
// Because it only ever touches words the user has in their dictionary, it cannot
// miscase ordinary prose.
const _TERM_CASING_ENABLED = process.env.DICTATION_TERM_CASING_ENABLED !== 'false';

function applyTermCasing(text, dictionaryWords = []) {
  if (!_TERM_CASING_ENABLED || !text || !dictionaryWords.length) return text;
  const map = new Map();
  for (const w of dictionaryWords) {
    if (w && /^[A-Za-z][A-Za-z0-9'+.-]*$/.test(w)) map.set(w.toLowerCase(), w);
  }
  if (!map.size) return text;
  return text.replace(/\b[A-Za-z][A-Za-z0-9'+.-]*\b/g, (tok) => {
    const canonical = map.get(tok.toLowerCase());
    return canonical && canonical !== tok ? canonical : tok;
  });
}

// ── Deterministic post-processor ──────────────────────────────────────────────
// Runs AFTER the LLM cleanup. ONLY fixes structural formatting bugs the LLM is
// unreliable at. No interpretation, no word changes, no capitalization.
// Kill switch: DICTATION_POSTPROCESS_ENABLED=false

const POSTPROCESS_ENABLED = process.env.DICTATION_POSTPROCESS_ENABLED !== 'false';

// Is this dictation STARTING a new sentence? Nothing before the cursor, a
// finished sentence, or a line break (dictationCase.js — the one rule the
// desktop's fast path shares). An ambiguous ending (a digit, a bracket)
// triggers NEITHER this nor the mid-sentence lowercasing, so the text is left
// exactly as Deepgram wrote it.
const { caretPosition, capitalizeFirst, lowercaseFirst } = require('./dictationCase');
function _fieldStartsFresh(fieldContext) {
  return caretPosition(fieldContext) === 'start';
}

// Add the first-word capital Deepgram left off (issue 5). Skips leading
// quotes/brackets/whitespace; only ever turns a lowercase letter uppercase, so
// it cannot corrupt a number, a symbol, or an already-capital opener. \p{Ll}
// (not [a-z]) so an accented opener — "élan", "über" — is capitalised too.
const _capitalizeFirstAlpha = capitalizeFirst;

function postProcessDictation(text, fieldContext = '') {
  if (!POSTPROCESS_ENABLED) return text;
  if (!text || !text.trim()) return text;

  let out = text;
  const fired = [];

  // 0. FIRST-WORD CAPITAL. Deepgram's smart_format capitalises after a period,
  //    so mid-message sentences arrive capitalised, but the opening token has no
  //    preceding sentence and streaming Nova often leaves it lowercase. Restore
  //    it when this is a fresh start; a mid-sentence continuation is left alone
  //    (the fast path lowercased it on purpose, and the LLM was told to flow on).
  if (_fieldStartsFresh(fieldContext)) {
    const r0 = _capitalizeFirstAlpha(out);
    if (r0 !== out) { fired.push('first_cap'); out = r0; }
  }

  // 0.5 EM/EN DASHES read as AI writing, never speech (issue 6). Deepgram never
  //     emits one from dictation — an em dash (or en dash) only ever arrives when
  //     the cleanup LLM added it as a stylistic connector, the exact "sounds
  //     rewritten by AI" being objected to. An em dash IS a spoken pause, so it
  //     becomes a COMMA — never a period: "I called John — Mary was out" must not
  //     turn into two sentences ("John. Mary"). A dash BETWEEN NUMBERS is a score
  //     or range ("10 – 7", "2020—2021") and becomes a plain hyphen. A hyphen
  //     inside a word is ASCII '-' and is never matched here at all.
  //
  //     GATED on a dash being present: the tidy-ups below (doubled punctuation,
  //     a comma the swap left in front of an ellipsis) must never touch dash-free
  //     text — otherwise a plain "wait..." would lose a dot.
  if (/[—–]/.test(out)) {
    let rDash = out
      .replace(/(\d)\s*[—–]\s*(\d)/g, '$1-$2')          // numeric range/score → hyphen
      .replace(/\s*[—–]\s*/g, ', ')                     // every other dash → comma pause
      .replace(/([.!?;:])[ \t]*,[ \t]*/g, '$1 ')        // "done. , next" → "done. next"
      .replace(/,[ \t]*,/g, ',')                        // ", ," → ","
      .replace(/,(?=[ \t]*(?:\.{2,}|…))/g, '')          // drop a comma left before an ellipsis
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    if (rDash !== out) { fired.push('em_dash'); out = rDash; }
  }

  // 1. Bare numbers at line/text start → proper numbered list items
  //    "1 When I go..." → "1. When I go..."
  const r1 = out.replace(/(^|\n)(\d{1,2}) ([A-Z])/g, '$1$2. $3');
  if (r1 !== out) { fired.push('bare_numbers'); out = r1; }

  // 2. Numbered items smashed together → split onto separate lines
  //    "...ticket2. When" → "...ticket\n2. When"
  const r2a = out.replace(/([.!?])(\s*)(\d{1,2}\.\s)/g, '$1\n$3');
  const r2b = r2a.replace(/([a-z,])\s*(\d{1,2}\.\s[A-Z])/g, '$1\n$2');
  if (r2b !== out) { fired.push('smashed_numbers'); out = r2b; }

  // 3. Bullet marker normalization → consistent "- " format
  //    "• item" → "- item", "* item" → "- item"
  const r3 = out.replace(/^[•*]\s/gm, '- ');
  if (r3 !== out) { fired.push('bullet_normalize'); out = r3; }

  // 4. Bullet/number missing space after marker
  //    "-item" → "- item"
  const r4 = out.replace(/^(-|•|\*)([^\s])/gm, '$1 $2');
  if (r4 !== out) { fired.push('marker_spacing'); out = r4; }

  // 5. Smashed bullet items → split
  //    "- First thing- Second thing" → "- First thing\n- Second thing"
  const r5 = out.replace(/([.!?])\s*(- [A-Z])/g, '$1\n$2');
  if (r5 !== out) { fired.push('smashed_bullets'); out = r5; }

  // 6. Collapse 3+ consecutive newlines → max 2
  const r6 = out.replace(/\n{3,}/g, '\n\n');
  if (r6 !== out) { fired.push('excess_newlines'); out = r6; }

  // 7. Trailing whitespace on lines
  const r7 = out.replace(/[ \t]+$/gm, '');
  if (r7 !== out) { fired.push('trailing_ws'); out = r7; }

  if (fired.length > 0) {
    logger.info('postprocess', `[postprocess] applied rules: [${fired.join(', ')}]`);
  }

  return out.trim();
}

// ── Style presets (the overlay "Style" view) ─────────────────────────────────
// The user picks a tone per app CATEGORY (personal / work / email / other) and
// an Auto Cleanup level. These ride along /transcribe as opts.styleSettings:
//   { personal:'casual', work:'formal', email:'formal', other:'formal', cleanup:'medium' }
// Tone presets steer the existing C:/F: machinery; cleanup levels control how
// aggressively the LLM edits (none = word-for-word … high = rewrite for polish).

// The classifier, the tone/cleanup resolution and the two deterministic
// transforms live in ONE place — the desktop app runs the same code from a
// build-time copy (scripts/stage-server.js), instead of the byte-identical
// duplicate it used to carry.
const {
  classifyStyleContext, resolveStylePreset, applyVeryCasual, applyExcited, fieldSignal,
} = require('./styleContext');

// Deterministic punctuation repair + the one casual-register rule. Extracted so
// the fast path and the LLM path cannot drift apart again (they had).
const { repairSentenceBoundaries, applyCasualPunctuation } = require('./sentenceRepair');

// Prompt guidance appended to the cleanup system prompt per tone preset.
const TONE_GUIDANCE = {
  formal:      'STYLE PRESET — the user chose FORMAL for this app: classify as F: unless the speech is unmistakably casual. Full capitalization and punctuation. This preference overrides the app-based tone hint above.',
  casual:      'STYLE PRESET — the user chose CASUAL for this app: classify as C: unless the speech is clearly formal/professional. This preference overrides the app-based tone hint above.',
  very_casual: 'STYLE PRESET — the user chose VERY CASUAL for this app: classify as C:. Relaxed texting style, minimal punctuation (keep question marks). This preference overrides the app-based tone hint above.',
  excited:     'STYLE PRESET — the user chose EXCITED for this app: use exclamation marks where enthusiasm fits naturally. Keep proper capitalization. This preference overrides the app-based tone hint above.',
};

// Smart, per-context style guidance — no hardcoded app list. We hand the model
// the RICH context (app + browser tab/site) and the user's chosen tone for each
// context, and let it figure out which context applies. Works for any app or
// website, including web apps the app-name alone can't identify.
const _TONE_WORD = { formal: 'formal', casual: 'casual', very_casual: 'very casual', excited: 'excited' };
function _smartStyleGuidance(styleSettings, styleContext, fieldHint) {
  const s = styleSettings && typeof styleSettings === 'object' ? styleSettings : {};
  const ctx = String(styleContext || '').trim();
  if (!ctx) return '';   // no rich context → fall back to the regex-resolved tone
  const t = (k) => _TONE_WORD[s[k]] || 'formal';
  // Handed the SAME verdict the deterministic classifier reached, rather than
  // left to infer it from the field text independently. Two classifiers given
  // different evidence is the bug this whole area was just fixed for.
  const _field = fieldHint
    ? `\nThe text already in that field is an ${fieldHint} (reply/quote/header markers), so treat this as the ${fieldHint} context unless the app above clearly says otherwise.`
    : '';
  return `STYLE PRESET (user-configured, per context) — pick the tone from WHERE the user is dictating.
The user is dictating in: "${ctx}".${_field}
Their chosen tone for each context:
- personal messaging (texts / DMs): ${t('personal')}
- work messaging (team chat): ${t('work')}
- email: ${t('email')}
- everything else: ${t('other')}
From the app / website above, decide which ONE context best fits, then write in that tone:
- formal → prefix "F:" with full capitalization and punctuation.
- casual / very casual → prefix "C:" with relaxed, minimal punctuation (keep question marks).
- excited → use exclamation marks where enthusiasm fits, keep proper capitalization.
This user preference OVERRIDES the app-based tone hint above.`;
}

// ── Dictation cleanup: the fixed few-shot ────────────────────────────────────
//
// Module-level, not built per call, because it is half of the cached prefix:
// the stable system prompt plus these examples are ~3.5k tokens that never vary
// between users or requests, and `primeDictationCache()` below has to be able to
// send byte-identical copies of them without going through a cleanup.
const DICTATION_FEW_SHOT = [
  // Casual — C: prefix, no periods
  { role: 'user', content: 'yeah man thats fine just leave it at the door' },
  { role: 'assistant', content: 'C: Yeah man that\'s fine just leave it at the door' },
  { role: 'user', content: 'hey babe um could you please call waseem im gonna come at like around eight pm' },
  { role: 'assistant', content: 'C: Hey babe could you please call Waseem, I\'m gonna come at like around 8pm' },
  { role: 'user', content: 'hey sounds good let me know when you are free' },
  { role: 'assistant', content: 'C: Hey sounds good let me know when you are free' },
  { role: 'user', content: 'yeah lets go to the uh advocate tomorrow ill be done by then' },
  { role: 'assistant', content: 'C: Yeah let\'s go to the advocate tomorrow, I\'ll be done by then' },
  { role: 'user', content: 'gonna grab groceries on the way home do you need anything' },
  { role: 'assistant', content: 'C: Gonna grab groceries on the way home, do you need anything?' },
  // Formal — F: prefix, with periods
  { role: 'user', content: 'so um the quarterly numbers came in and uh revenue is up twelve percent from last quarter I think we should schedule a review' },
  { role: 'assistant', content: 'F: The quarterly numbers came in and revenue is up 12% from last quarter. I think we should schedule a review.' },
  { role: 'user', content: 'ill be out of office next monday through wednesday please forward any urgent items to lisa' },
  { role: 'assistant', content: 'F: I\'ll be out of office next Monday through Wednesday. Please forward any urgent items to Lisa.' },
  { role: 'user', content: 'can we uh reschedule the standup to two thirty instead of two because I have a conflict' },
  { role: 'assistant', content: 'F: Can we reschedule the standup to 2:30 instead of 2 because I have a conflict?' },
  { role: 'user', content: 'the api endpoint is returning a four oh four error when we hit slash users slash profile we need to check the route config and make sure the middleware is applied correctly' },
  { role: 'assistant', content: 'F: The API endpoint is returning a 404 error when we hit /users/profile. We need to check the route config and make sure the middleware is applied correctly.' },
  // Vocabulary preservation — technical identifiers and custom dictionary terms kept exactly
  { role: 'user', content: 'we need to add pgvector support to the embeddings table and the hnsw index needs to be rebuilt after migration' },
  { role: 'assistant', content: 'F: We need to add pgvector support to the embeddings table and the HNSW index needs to be rebuilt after migration.' },
  { role: 'user', content: 'the use effect hook is firing twice because react eighteen strict mode yeah thats expected in dev' },
  { role: 'assistant', content: 'C: The useEffect hook is firing twice because React 18 strict mode — yeah that\'s expected in dev.' },
  { role: 'user', content: 'hey can you update the app context prop in quick mind so it passes the focused app name down to the dictation component' },
  { role: 'assistant', content: 'C: Hey can you update the appContext prop in QuickMind so it passes the focused app name down to the dictation component.' },
  // Structural inference — punctuation, paragraphs, lists inferred from natural speech (no spoken commands)
  // Email: greeting and closing → paragraph breaks inferred
  { role: 'user', content: 'hey sarah just wanted to let you know the meeting got moved to four pm tomorrow can you confirm by end of day thanks' },
  { role: 'assistant', content: 'C: Hey Sarah,\n\nJust wanted to let you know the meeting got moved to 4 PM tomorrow. Can you confirm by end of day?\n\nThanks' },
  // Formal email with inferred closing
  { role: 'user', content: 'hi team the deployment is scheduled for friday night at ten pm eastern all services will be down for approximately thirty minutes please plan accordingly best regards' },
  { role: 'assistant', content: 'F: Hi team,\n\nThe deployment is scheduled for Friday night at 10 PM Eastern. All services will be down for approximately 30 minutes. Please plan accordingly.\n\nBest regards' },
  // List inferred from explicit enumeration
  { role: 'user', content: 'there are three things we need to fix before the release first the login page is broken on mobile second the export button throws an error and third the dark mode colors are wrong' },
  { role: 'assistant', content: 'F: There are three things we need to fix before the release:\n\n1. The login page is broken on mobile.\n2. The export button throws an error.\n3. The dark mode colors are wrong.' },
  // List counted off in DIGITS — Deepgram writes a spoken "one" and "two" as
  // digits, mid-sentence, and the first item continues the sentence before it
  // (2026-10-29: this shape was pasted as one paragraph). Lead-in ends in a
  // colon; the implied subject is the one word supplied.
  { role: 'user', content: "again it said it saved my changes but I don't see anything saved 1 is not showing me the confirmation and 2, when I reopen the page, the old version is still there" },
  { role: 'assistant', content: "C: Again, it said it saved my changes, but I don't see anything saved:\n\n1. It's not showing me the confirmation.\n2. When I reopen the page, the old version is still there." },
  // A set announced and named without counting → bullets.
  { role: 'user', content: 'for the offsite the things we still need are a venue near the office a caterer and someone to run the projector' },
  { role: 'assistant', content: 'F: For the offsite, the things we still need are:\n\n- A venue near the office\n- A caterer\n- Someone to run the projector' },
  // Question inferred from sentence structure (no "question mark" spoken)
  { role: 'user', content: 'do you have time to review the pull request today or should I ask someone else' },
  { role: 'assistant', content: 'C: Do you have time to review the pull request today, or should I ask someone else?' },
  // Multi-paragraph inferred from topic shift
  { role: 'user', content: 'so the BLE tests came back clean all units passed we think the elevated readings last week were just charger interference on the other hand the firmware update is still blocked because legal needs to sign off on the new OTA terms' },
  { role: 'assistant', content: 'F: The BLE tests came back clean — all units passed. We think the elevated readings last week were just charger interference.\n\nOn the other hand, the firmware update is still blocked because legal needs to sign off on the new OTA terms.' },
  // CASUAL walkthrough — the shape that used to come back as one 45-word blob.
  // Casual register, but still full sentence boundaries and a paragraph break at
  // each step of the sequence. Note the transcription repair too: "the earn the
  // app" is not a phrase, and context says the speaker meant "open the app".
  { role: 'user', content: "it's literally just a matter of having them open up the link They have to follow the email where they gotta go and download the earn the app, or install the drivers, and then run it as open login and that's pretty much it really" },
  { role: 'assistant', content: "C: It's literally just a matter of having them open up the link.\n\nThey have to follow the email, go through the download, open the app, and then install the drivers.\n\nRun it as admin, and that's pretty much it, really." },
  // Casual Slack message — minimal punctuation, natural voice
  { role: 'user', content: 'hey quick heads up the staging build is broken if you need to test anything use prod-mirror instead ill fix it this afternoon' },
  { role: 'assistant', content: 'C: Hey quick heads up — the staging build is broken. If you need to test anything, use prod-mirror instead. I\'ll fix it this afternoon.' },
  // Self-correction — keep only the corrected version, never both
  { role: 'user', content: 'can you send the invoice to bob no sorry to alice by end of day' },
  { role: 'assistant', content: 'C: Can you send the invoice to Alice by end of day?' },
  { role: 'user', content: 'lets meet at three uh actually four thirty works better for me' },
  { role: 'assistant', content: 'C: Let\'s meet at 4:30, that works better for me.' },
  // False start — drop the abandoned fragment
  { role: 'user', content: 'i was thinking we could um you know what just go ahead and merge it' },
  { role: 'assistant', content: 'C: Just go ahead and merge it.' },
  // "or actually not X, Y" — a correction that REVERSES the claim: keep only
  // the corrected value, drop both the wrong claim and the correction cue.
  { role: 'user', content: 'make the top header text smaller so that the video becomes larger because the video right now is too big or actually not too big too small' },
  { role: 'assistant', content: 'F: Make the top header text smaller so that the video becomes larger, because the video right now is too small.' },
  // "Actually, no." as its own sentence — Deepgram's punctuation makes the cue
  // look like a statement. Still a correction: the second sandwich wins.
  { role: 'user', content: 'i had a turkey sandwich for dinner actually no a peanut butter sandwich for dinner' },
  { role: 'assistant', content: 'C: I had a peanut butter sandwich for dinner.' },
  // Two corrections in one breath, the second with NO cue at all — "at 10 at
  // 11" is a repeated slot: keep the last value in each slot.
  { role: 'user', content: 'lets have lunch on tuesday actually no scratch that wednesday and lets meet up at 10 at 11' },
  { role: 'assistant', content: 'C: Let\'s have lunch on Wednesday and let\'s meet up at 11.' },
  // "I mean" between two values of one kind is a correction, not a hedge. The
  // hedge rule used to win here: the cue went and BOTH days stayed.
  { role: 'user', content: 'lets have a meeting on sunday i mean monday' },
  { role: 'assistant', content: 'C: Let\'s have a meeting on Monday.' },
  { role: 'user', content: 'i had peanut butter and jelly for lunch i mean dinner' },
  { role: 'assistant', content: 'C: I had peanut butter and jelly for dinner.' },
  // The correction restates the whole clause: keep ONE clause, carrying the
  // corrected value, and drop the hedging that belonged to the wrong one.
  { role: 'user', content: 'i had like two or three 3 eggs today or actually no i have 1 egg today' },
  { role: 'assistant', content: 'C: I had 1 egg today.' },
  { role: 'user', content: 'the file is in the downloads folder no wait the desktop folder can you grab it' },
  { role: 'assistant', content: 'C: The file is in the desktop folder, can you grab it?' },
  // NOT corrections: "I mean" as emphasis and "actually" as an adverb stay.
  { role: 'user', content: 'i mean its not the end of the world we can actually ship it next week' },
  { role: 'assistant', content: 'C: I mean, it\'s not the end of the world. We can actually ship it next week.' },
];

// ── Dictation cache priming ───────────────────────────────────────────────────
//
// The first cleanup to land in a cold cache window pays a cache WRITE, which is
// both slower and dearer than an ordinary uncached call — so the request that
// makes the cache useful is the one request that gets no benefit from it, and on
// a quiet account (one dictation every few minutes) that is EVERY request.
//
// The fix is to move the write off the user's clock. Recording start is the
// moment to do it: the user is talking, nobody is waiting, and by the time they
// stop the prefix is a read. The client pings /api/ai/dictation-warm when the
// mic opens (desktop/ipc/pill.js, the `deepgram:start` handler).
//
// This is throttled PROCESS-WIDE rather than per user, because the cached prefix
// is user-independent by construction: the stable system block and the few-shot
// are the same bytes for everyone, and everything personal (field context, app,
// style preset, rules, dictionary) rides in the final message, AFTER the
// breakpoint. So one prime per window warms the cache for every user on the box.
const PRIME_WINDOW_MS = 4 * 60 * 1000;   // Anthropic's ephemeral TTL is ~5 min
let _primedAt = 0;
let _priming  = false;

/**
 * Warm the dictation-cleanup prompt cache. Cheap (~3.5k cached input tokens and
 * a handful of output ones, at most once per PRIME_WINDOW_MS) and best-effort.
 *
 * @returns {Promise<boolean>} true if a prime was actually sent
 */
async function primeDictationCache() {
  const now = Date.now();
  if (_priming || now - _primedAt < PRIME_WINDOW_MS) return false;
  _priming  = true;
  // Stamp BEFORE the await, not after: ten users starting to dictate in the same
  // second must produce one prime, not ten racing on an unmoved timestamp.
  _primedAt = now;
  try {
    // Byte-identical to the prefix cleanDictation sends: same system array, same
    // few-shot, same breakpoint. Only the trailing message differs, and that sits
    // past the breakpoint where it cannot affect the cache entry.
    await backgroundCompletionWithMessages([PROMPTS.dictationCleanup], [
      ...DICTATION_FEW_SHOT,
      { role: 'user', content: 'ok' },
    ], {
      // Not `interactive`: nobody is waiting on this, and it must never jump the
      // queue ahead of a real cleanup. If the background queue is deep enough to
      // shed it, the server is busy and priming is the wrong thing to insist on —
      // the real request then pays the write exactly as it did before.
      // The cleanup's own model: a cache is per model, so priming any other
      // one warms an entry the cleanup never reads.
      maxTokens: 4, priority: 'normal', label: 'dictation-cache-prime', tier: 'dictation',
      cacheBreakpoint: DICTATION_FEW_SHOT.length - 1,
    });
    return true;
  } catch (e) {
    logger.warn('dictation', `[cache-prime] failed: ${e.message}`);
    return false;
  } finally {
    _priming = false;
  }
}

// ── Dictation cleanup ─────────────────────────────────────────────────────────

const { hasSelfCorrectionCue, hasListCue } = require('./dictationCues');
// How much room the cleanup gets for a dictation this long (2026-11-09).
const { cleanupMaxTokens } = require('./dictationRoom');
const { checkCleanup } = require('./dictationSafety');

async function cleanDictation(rawText, appContext, dictionaryWords, opts = {}) {
  const { fieldContext = '', recentDictation = [], confidence = 1, userId } = opts;
  if (!rawText || !rawText.trim()) return rawText;

  // Style preset for this app category (tone + cleanup level). Defaults to
  // null tone + 'medium' cleanup, which is exactly today's behavior.
  // THE RICHEST CONTEXT WE HAVE, not the bare app name. `styleContext` is the
  // app-plus-tab string ("Google Chrome — WhatsApp") that _smartStyleGuidance
  // hands the model; classifying the bare name instead meant the regex saw
  // "Google Chrome" and answered `other` while the model answered `personal`.
  // The prose then followed the model and the deterministic transforms below
  // followed the regex, so a user whose personal tone is VERY CASUAL got a
  // casually-worded message that was never lowercased — the chosen tone,
  // half-applied, in exactly the web-app case the smart classifier exists for.
  // …and the FIELD, which says what the user is doing rather than which program
  // is open. It only breaks ties (see classifyStyleContext), so a known app is
  // still the app the user chose a tone for.
  const style = resolveStylePreset(opts.styleSettings, opts.styleContext || appContext, fieldContext);

  // Cleanup level NONE — word-for-word, keeps every "um". Return untouched.
  if (style.cleanup === 'none') {
    logDictationPair({ userId, rawText, cleanedText: rawText, appContext, fieldContext, confidence, wordCount: rawText.split(/\s+/).length, skippedLlm: true, modelUsed: null, path: 'style_none' });
    return rawText;
  }

  // Step 0 — filler removal + stutter collapse + repeated-phrase (false-start)
  // collapse. Applies to both the fast path and the LLM-bound text.
  const cleanedFillers = fixSpokenOne(collapseFillerClusters(collapseRepeatedPhrases(collapseDisfluencies(removeFillers(rawText))))).trim();

  // Step 1 — FAST PATH: skip LLM when Deepgram's output is already good enough.
  // Nova-3 with smart_format handles capitalization, punctuation, and numerals well.
  // The LLM is only needed for structural formatting (lists, paragraphs, tone) and
  // complex dictation. Simple conversational text doesn't benefit from it.
  // IMPORTANT: use Deepgram's output WITH periods intact — don't strip them here.
  // Cleanup LIGHT forces the deterministic path (filler/grammar only, no LLM);
  // HIGH always uses the LLM so it can rewrite for brevity and polish.
  const wordCount = cleanedFillers.split(/\s+/).length;
  // Digit ordinals (1st/2nd/3rd…) route to the LLM: Deepgram's numerals
  // formatting converts spoken "first" → "1st" even mid-prose ("we 1st launched
  // the app"), and only the LLM can restore the word form contextually while
  // keeping legitimate date/ranking ordinals ("June 1st") as digits.
  // A spoken enumeration in digits ("1 is not showing… and 2, when I go…") is
  // a list too: Deepgram writes a spoken "one" and "two" as digits
  // (dictationCues.hasListCue, the same gate the desktop's fast path runs).
  const hasStructuralCues = /\b(first|second|third|fourth|one|two|three|four|number|bullet|couple of things|few things|things to|steps to|here'?s what|there are)\b|\d+(?:st|nd|rd|th)\b/i.test(cleanedFillers)
    || hasListCue(cleanedFillers);
  // Self-correction / abandoned-fragment cues need the LLM to resolve safely
  // (deciding WHICH words to drop is semantic — a deterministic deletion could
  // mangle "no matter what" or a literal "I mean"). Decided on the RAW text,
  // punctuation-insensitive (dictationCues.js): the old literal-phrase regex on
  // the filler-stripped text let "Actually, no. A peanut butter sandwich…"
  // ship with both sandwiches while "scratch that" was caught.
  const hasDisfluencyCues = hasSelfCorrectionCue(rawText);
  const isShortAndClean = style.cleanup === 'light'
    || (style.cleanup !== 'high' && wordCount <= AI.dictationFastMaxWords && confidence >= 0.90 && !hasStructuralCues && !hasDisfluencyCues);

  if (isShortAndClean) {
    logger.info('dictation', `[cleanup] Fast path — ${wordCount} words, confidence ${confidence.toFixed(2)}, skipping LLM`);
    // Use Deepgram's smart_format output directly — periods, caps, numerals are good.
    // Good, but not perfect: it will start a new thought with a capital and drop
    // the period in front of it. On this path nothing else ever looks at the
    // text, so that orphan used to ship exactly as transcribed — which is how a
    // 45-word dictation came out as one run-on sentence. Repair it first, so
    // "Cleans fillers & grammar instantly" is a promise the path actually keeps.
    let fast = repairSentenceBoundaries(cleanedFillers);

    // Mid-sentence (the text before the cursor ends in a word or a pause on
    // the same line): flow on in lowercase — "I" and acronyms keep theirs.
    if (caretPosition(fieldContext) === 'continue') fast = lowercaseFirst(fast);

    // Casual tone: soften periods after greetings/connectors into commas.
    // "Hey. How's it going?" → "Hey, how's it going?"
    // "Okay. Yeah. Sounds good" → "Okay, yeah, sounds good"
    // Only triggers on a curated word list — never on arbitrary short words.
    // FORMAL style preset: keep Deepgram's full punctuation — no softening,
    // keep the trailing period.
    if (style.tone === 'excited') {
      // EXCITED style preset: add exclamation marks, keep proper capitalization.
      fast = applyExcited(fast);
    } else if (style.tone === 'casual' || style.tone === 'very_casual') {
      // Casual softening applies ONLY when casual is explicitly chosen. An
      // UNRESOLVED tone (null — app didn't classify, or category unset) is neutral:
      // keep Deepgram's caps + punctuation, same as formal. (It used to fall in
      // here and get silently casual-ified, which looked like "formal was ignored".)
      fast = applyCasualPunctuation(fast);

      // VERY CASUAL style preset: no-caps texting style
      if (style.tone === 'very_casual') fast = applyVeryCasual(fast);
    }

    // Fix acronym / product-name casing deterministically (e.g. "the api docs"
    // → "the API docs"). This is what keeps short dictations accurate without
    // paying for an LLM round-trip.
    fast = applyTermCasing(fast, dictionaryWords);

    const fastResult = postProcessDictation(fast, fieldContext);
    logDictationPair({ userId, rawText, cleanedText: fastResult, appContext, fieldContext, confidence, wordCount, skippedLlm: true, modelUsed: null, path: 'fast' });
    return fastResult;
  }

  // Step 2 — LLM path: strip Deepgram's periods so the LLM decides punctuation
  // from scratch. This is what we SEND, and only that.
  const preProcessed = cleanedFillers.replace(/\.(\s+|$)/g, '$1').trim();

  // …and this is what we FALL BACK TO. They used to be the same string, which
  // meant an overloaded model, an empty completion, a timeout or a safety
  // rejection all handed the user text with every single period deleted —
  // strictly worse than shipping Deepgram's own punctuation and doing nothing.
  // De-punctuating is a prompt technique; it is not an output format.
  const fallbackText = repairSentenceBoundaries(cleanedFillers);

  // LLM cleanup: infers all punctuation, structure, and tone from natural speech.
  // Runs on its own model (config.js 'dictation': Claude Haiku 5.5 with its
  // thinking off since 2026-11-03, Haiku 4.5 when Anthropic is overloaded).
  // Uses Claude Haiku — it follows the "never reword" rule far more faithfully than
  // the old Groq llama-3.3 path (which over-rewrote and got safety-rejected), and
  // keeps QuickMind on a single provider. The ~13% of dictations that reach here
  // (lists/emails/self-corrections) absorb the small latency; the fast path is
  // untouched. Falls back to the pre-processed text if no LLM is reachable.

  // Base prompt comes from config so it's configurable via PROMPT_DICTATION env var
  // ── STABLE HALF vs PER-REQUEST HALF ──────────────────────────────────────
  // Everything below used to be appended onto ONE string, which made the whole
  // prompt per-request: a single line about the focused app changed the prefix,
  // so the ~1.8k-token base AND the ~1.8k-token few-shot behind it were
  // re-processed on every dictation and none of it could be cached.
  //
  // The base never varies. Keeping it separate lets the cache breakpoint sit
  // after the few-shot, so the ~3.5k-token fixed prefix is read back instead of
  // rebuilt. The few-shot sits inside it because the base alone (~1.8k then)
  // was under Haiku's minimum cacheable prefix. That minimum is 4,096 tokens on
  // Haiku 4.5 (the fallback) and 512 on Haiku 5.5; the prefix is now ~17k
  // characters, about 4.2-4.8k tokens on 4.5's tokenizer.
  const stablePrompt = PROMPTS.dictationCleanup;
  let systemPrompt = '';

  // Field context — text already in the input field before the cursor.
  // This is the magic: the LLM sees what's already typed and continues naturally.
  if (fieldContext && fieldContext.trim()) {
    systemPrompt += `\n\nFIELD CONTEXT — text already typed in the input field before the cursor (continue naturally from here, match the tone and style, do NOT repeat this text):
"""
${fieldContext.trim().slice(-400)}
"""`;
  }

  // Recent dictation history — what the user dictated in the last ~2 minutes.
  // Provides continuity so the model doesn't re-introduce greetings, maintains tone.
  if (recentDictation && recentDictation.length > 0) {
    systemPrompt += `\n\nRECENT DICTATION — what the user dictated moments ago (maintain continuity, don't repeat greetings or closings already said):
${recentDictation.map(d => `• ${d.slice(0, 200)}`).join('\n')}`;
  }

  // App-context hint — tells the model the active app for tone + formatting decisions
  if (appContext && appContext.trim()) {
    const app = appContext.trim();
    const isTechnical = /code|terminal|vim|emacs|studio|xcode|intellij|pycharm|cursor|vscode|vs code|sublime|notepad\+\+|bash|shell|sql|jupyter/i.test(app);
    const isCasualApp = /imessage|messages|whatsapp|telegram|discord|signal|messenger|sms|slack|teams chat/i.test(app);
    const isFormalApp = /outlook|mail|gmail|word|docs|notion|pages|notes|google doc/i.test(app);
    if (isTechnical) {
      systemPrompt += `\n\nApp context: the user is dictating in ${app}. Preserve technical identifiers, code tokens, variable names, and punctuation exactly as spoken. Do not reformat code-like content.`;
    } else if (isCasualApp) {
      systemPrompt += `\n\nApp context: the user is dictating in ${app}. This is a messaging app — lean towards C: (casual) unless the speech itself is clearly formal/professional.`;
    } else if (isFormalApp) {
      systemPrompt += `\n\nApp context: the user is dictating in ${app}. This is a formal context — lean towards F: (formal) unless the speech itself is clearly casual.`;
    } else {
      systemPrompt += `\n\nApp context: the user is dictating in ${app}. Classify tone based on the speech content.`;
    }
  }

  // Style preset — the user's per-context tone choice, appended AFTER the
  // app-context hint so it wins. Prefer the SMART form (rich app+tab context →
  // the model classifies the context itself, no hardcoded list); fall back to
  // the single tone the regex resolved from the bare app name.
  const _smartGuidance = _smartStyleGuidance(opts.styleSettings, opts.styleContext, fieldSignal(fieldContext));
  if (_smartGuidance) {
    systemPrompt += `\n\n${_smartGuidance}`;
  } else if (style.tone && TONE_GUIDANCE[style.tone]) {
    systemPrompt += `\n\n${TONE_GUIDANCE[style.tone]}`;
  }
  if (style.cleanup === 'high') {
    systemPrompt += `\n\nCLEANUP LEVEL: HIGH — the user wants polished output. Rewrite for brevity: tighten wording, drop redundancy and hedges, while preserving meaning, tone, and every concrete detail (names, numbers, dates).`;
  }

  // USER WRITING RULES — mandatory, user-authored (Styles & Rules tab). Apply them
  // to this cleanup; they affect formatting/style/signoff, not the meaning of what
  // was said. Appended last so they take precedence over the tone/app heuristics.
  const _rules = Array.isArray(opts.writingRules) ? opts.writingRules : [];
  if (_rules.length) {
    // This is the user's OWN dictated text being cleaned up — not an assistant reply.
    // Apply ONLY rules about wording/punctuation/spelling/capitalization/formatting/
    // signoff. IGNORE rules about how the assistant addresses the user, response
    // length, or conversational tone — never inject a nickname/greeting or shorten
    // the user's meaning here.
    systemPrompt += `\n\nUSER RULES (apply the writing/formatting ones only) — the user has standing rules. While cleaning up THIS text, apply only the ones about wording, punctuation, spelling, capitalization, formatting, or signoff. IGNORE any rule about how the assistant addresses the user, response length, or reply tone — this is the user's own dictated text, not your reply, so never add a name/greeting or change their meaning:\n${_rules.map(r => `• ${r.name}: ${r.instructions}`).join('\n')}`;
  }

  if (dictionaryWords && dictionaryWords.length > 0) {
    systemPrompt += `\n\nCustom dictionary — use these exact spellings when the speaker says these words: ${dictionaryWords.join(', ')}`;
  }

  // Few-shot examples — C:/F: prefix teaches the model to classify tone
  // Code then deterministically strips periods for casual, keeps for formal

  // Helper: parse the C:/F: tone prefix and apply the safety check / period logic
  function parseCleanupResponse(raw, fallback) {
    let tone = 'F';
    let cleaned = raw;
    const prefixMatch = raw.match(/^([CF]):\s*/);
    if (prefixMatch) {
      tone = prefixMatch[1];
      cleaned = raw.slice(prefixMatch[0].length);
    }
    logger.info('dictation', `[cleanup] Tone: ${tone === 'C' ? 'casual' : 'formal'} | "${cleaned.slice(0, 60)}"`);

    // Word-level safety check (dictationSafety.js): enough of the speaker's
    // words kept, none invented. Punctuation is ignored on both sides — adding
    // it is the cleanup's whole job, so "results." must still match "results".
    // HIGH cleanup rewrites for brevity by design — relax the retention floor so
    // legitimate tightening isn't rejected. Injection stays strict regardless.
    // A spoken self-correction is the other case where words legitimately go:
    // then what must survive is the corrected version, not the retracted one.
    const retentionMin = style.cleanup === 'high'
      ? Math.min(AI.dictationRetentionMin, 0.45)
      : AI.dictationRetentionMin;
    const safety = checkCleanup(fallback, cleaned, {
      retentionMin, injectionMax: AI.dictationInjectionMax, correction: hasDisfluencyCues,
    });
    if (!safety.ok) {
      logger.warn('dictation', `[cleanup] Rejected (${safety.reason}) — retention ${(safety.retention * 100).toFixed(0)}% injection ${(safety.injection * 100).toFixed(0)}%${safety.tail == null ? '' : ` correction kept ${(safety.tail * 100).toFixed(0)}%`}. Falling back to pre-processed.`);
      return { text: postProcessDictation(fallback, fieldContext), rejected: true };
    }
    // Safety net for a model that echoed an orphaned capital straight through
    // from the transcript instead of re-punctuating around it. Runs BEFORE the
    // casual rule so that rule sees real sentence boundaries to soften.
    cleaned = repairSentenceBoundaries(cleaned);
    // Casual register — the SAME rule the fast path uses. This used to delete
    // every period in the text, which turned the model's own multi-sentence
    // casual output (see the "staging build is broken" example above) into a
    // run-on. Casual is a register, not an absence of sentence boundaries.
    if (tone === 'C') {
      cleaned = applyCasualPunctuation(cleaned);
    }
    if (style.tone === 'very_casual') cleaned = applyVeryCasual(cleaned);
    cleaned = applyTermCasing(cleaned, dictionaryWords);
    return { text: postProcessDictation(cleaned, fieldContext), rejected: false };
  }

  try {
    // The per-request guidance rides with the input, AFTER the few-shot, so the
    // cached prefix stays byte-identical across dictations. `cacheBreakpoint`
    // names the last few-shot as the end of that prefix — left at its default
    // it would land on this message, the one thing never the same twice.
    const _perRequest = systemPrompt
      ? `${systemPrompt.trim()}\n\n---\nClean up the following, applying everything above:\n`
      : '';
    const _t0 = Date.now();
    // ROOM FOR THE WHOLE DICTATION, and every word kept when there is not
    // (2026-11-09, dictationRoom.js). The answer limit grows with the words
    // said; an answer that still reaches it was cut, and a cut answer passes
    // the word check below (a word counts as kept if it appears anywhere), so
    // it is never pasted: the uncleaned transcript goes instead. So does an
    // answer later than the client can wait (opts.deadlineMs, set by the route).
    let _ranOut = false;
    const _answer = backgroundCompletionWithMessages([stablePrompt], [
      ...DICTATION_FEW_SHOT,
      { role: 'user', content: _perRequest + preProcessed },
    ], {
      maxTokens: cleanupMaxTokens(preProcessed), priority: 'interactive',
      label: 'dictation-cleanup', tier: 'dictation',
      cacheBreakpoint: DICTATION_FEW_SHOT.length - 1,
      onFinish: (reason) => { if (reason === 'length') _ranOut = true; },
    });
    const _LATE = Symbol('late');
    let _lateTimer = null;
    const _got = Number.isFinite(opts.deadlineMs) && opts.deadlineMs > 0
      ? await Promise.race([_answer, new Promise((r) => { _lateTimer = setTimeout(() => r(_LATE), opts.deadlineMs); })])
      : await _answer;
    clearTimeout(_lateTimer);
    if (_got === _LATE) {
      _answer.catch(() => {});   // it may still fail after we stopped listening
      logger.warn('dictation', `[cleanup] no answer within ${opts.deadlineMs}ms (${wordCount} words): the uncleaned transcript goes instead`);
      logDictationPair({ userId, rawText, cleanedText: fallbackText, appContext, fieldContext, confidence, wordCount, skippedLlm: false, modelUsed: OPENROUTER.models['dictation'], path: 'deadline' });
      return postProcessDictation(fallbackText, fieldContext);
    }
    if (_ranOut) {
      logger.warn('dictation', `[cleanup] the answer reached its limit (${cleanupMaxTokens(preProcessed)} tokens, ${wordCount} words): the uncleaned transcript goes instead`);
      logDictationPair({ userId, rawText, cleanedText: fallbackText, appContext, fieldContext, confidence, wordCount, skippedLlm: false, modelUsed: OPENROUTER.models['dictation'], path: 'cut' });
      return postProcessDictation(fallbackText, fieldContext);
    }
    const raw = (_got || '').trim() || fallbackText;
    // The measurement for the cleanup model: queue wait, the model and the
    // network, from asking to having the whole answer (it pastes at once).
    logger.info('dictation', `[cleanup] ${OPENROUTER.models['dictation']} answered in ${Date.now() - _t0}ms (${wordCount} words)`);
    // The parser says whether the safety check threw the answer out. It used
    // to be inferred as `result === fallbackText`, which was never true: the
    // fallback goes through postProcessDictation on the way out, so every
    // rejection was logged as a successful llm_haiku cleanup and the table
    // that should have shown self-corrections being rejected showed nothing.
    const { text: result, rejected: safetyRejected } = parseCleanupResponse(raw, fallbackText);
    // `llm_haiku` names the LLM path, as every earlier row does; the model is
    // model_used.
    logDictationPair({ userId, rawText, cleanedText: result, appContext, fieldContext, confidence, wordCount, skippedLlm: false, modelUsed: OPENROUTER.models['dictation'], path: safetyRejected ? 'safety_reject' : 'llm_haiku' });
    return result;
  } catch {
    logDictationPair({ userId, rawText, cleanedText: fallbackText, appContext, fieldContext, confidence, wordCount, skippedLlm: false, modelUsed: 'error', path: 'error' });
    return postProcessDictation(fallbackText, fieldContext);
  }
}

// ── Command mic correction ────────────────────────────────────────────────────
//
// Light-touch Haiku pass that runs on command-mic transcripts (clean: false).
// Fixes capitalization and spelling of technical terms and proper nouns only.
// Does NOT rephrase, restructure, or add punctuation.
// Safety check (80% retention / 10% injection) aborts if Haiku hallucinates.

const _CMD_CORRECT_SYSTEM = `You are a minimal voice-command transcript corrector.

Fix ONLY:
1. Capitalization of proper nouns, product names, and technical acronyms (e.g. github → GitHub, api → API, typescript → TypeScript, sql → SQL)
2. Casing of words in the user's custom vocabulary list when spoken

Rules — enforce strictly:
- Do NOT add, remove, or reorder any words
- Do NOT add punctuation or capitalization beyond what is listed above
- Do NOT fix grammar or rephrase anything
- If a word is ambiguous (e.g. "react" could mean the emotion or the library), use the surrounding context to decide — default to lowercase if unclear
- Return ONLY the corrected text with no explanation, labels, or extra characters
- If nothing needs correction, return the text exactly as given`;

/**
 * Correct capitalization/spelling of technical terms in a raw command transcript.
 *
 * @param {string}   rawText
 * @param {object}   opts
 * @param {string[]} opts.vocabulary       User's dictionary words
 * @param {string[]} opts.recentNarratives Recent narrative memory snippets (proper noun context)
 * @param {string}   opts.appContext       Active app name(s)
 * @returns {Promise<string>} corrected text (or original if safety check fails / timeout)
 */
async function correctCommand(rawText, { vocabulary = [], recentNarratives = [], appContext = '', userId } = {}) {
  if (!rawText || !rawText.trim()) return rawText;
  if (!COMMAND_CORRECTION.enabled) return rawText;

  let systemPrompt = _CMD_CORRECT_SYSTEM;

  if (vocabulary.length > 0) {
    systemPrompt += `\n\nUser vocabulary — match casing exactly: ${vocabulary.slice(0, 50).join(', ')}`;
  }
  if (recentNarratives.length > 0) {
    const narrativeCtx = recentNarratives.slice(0, 3).join(' | ');
    systemPrompt += `\n\nRecent context (for proper noun hints): ${narrativeCtx.slice(0, 400)}`;
  }
  if (appContext) {
    systemPrompt += `\n\nActive app: ${appContext}`;
  }

  const FILLERS = new Set(['um','uh','erm','er','hmm','hm','like','you','know','i','mean','actually','basically','literally','right','okay','ok','so','well','just','anyway']);

  function _safetyCheck(corrected) {
    const inWords  = rawText.toLowerCase().split(/\s+/);
    const outWords = corrected.toLowerCase().split(/\s+/);
    const inSet    = new Set(inWords);
    const meaningful = inWords.filter(w => !FILLERS.has(w));
    const retained   = meaningful.filter(w => outWords.includes(w)).length;
    const retentionRatio = retained / Math.max(meaningful.length, 1);
    const injected       = outWords.filter(w => w.length > 3 && !inSet.has(w));
    const injectionRatio = injected.length / Math.max(outWords.length, 1);
    if (retentionRatio < COMMAND_CORRECTION.retentionMin || injectionRatio > COMMAND_CORRECTION.injectionMax) {
      logger.warn('cmd-correct', `[command-correct] safety fail — retention ${(retentionRatio*100).toFixed(0)}% injection ${(injectionRatio*100).toFixed(0)}% — returning original`);
      return rawText;
    }
    return corrected;
  }

  try {
    const corrected = await Promise.race([
      backgroundCompletionWithMessages(systemPrompt, [
        // Few-shot: teach the model the exact behaviour expected
        { role: 'user',      content: 'open quickmind settings' },
        { role: 'assistant', content: 'open QuickMind settings' },
        { role: 'user',      content: 'search for hnsw index in the codebase' },
        { role: 'assistant', content: 'search for HNSW index in the codebase' },
        { role: 'user',      content: 'deploy to aws using terraform' },
        { role: 'assistant', content: 'deploy to AWS using Terraform' },
        { role: 'user',      content: 'add pgvector support to the embeddings table' },
        { role: 'assistant', content: 'add pgvector support to the embeddings table' },
        { role: 'user',      content: rawText },
      ], { priority: 'interactive', label: 'command-correct', tier: 'quality', userId }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('cmd_correct_timeout')), COMMAND_CORRECTION.timeoutMs)
      ),
    ]);

    const trimmed = (corrected || '').trim();
    if (!trimmed) return rawText;

    const result = _safetyCheck(trimmed);
    logger.info('cmd-correct', `[command-correct] "${rawText.slice(0,50)}" → "${result.slice(0,50)}"`);
    return result;
  } catch (err) {
    if (err.message !== 'cmd_correct_timeout') {
      logger.warn('cmd-correct', `[command-correct] error: ${err.message}`);
    } else {
      logger.warn('cmd-correct', `[command-correct] timed out after ${COMMAND_CORRECTION.timeoutMs}ms — returning original`);
    }
    return rawText;
  }
}

// ── Embeddings ────────────────────────────────────────────────────────────────
// Voyage (voyage-large-2, 1536 dims) on QuickMind's own servers; TEI beside
// the API on a company's own server (embeddings.js, ADR 0046). `kind` marks a
// search query apart from text being stored: the models a self-hosted server
// runs encode the two differently, Voyage's here does not.
const { embeddingSettings, teiEmbed } = require('./embeddings');

// One embedding, no caching.
async function _fetchEmbeddingRaw(text, kind = 'document', settings = embeddingSettings()) {
  if (settings.provider === 'tei') return (await teiEmbed([text], { kind, settings }))[0];
  const client = getVoyageClient();
  for (let attempt = 0; attempt <= TIMEOUTS.retryMaxAttempts; attempt++) {
    if (attempt > 0) {
      const delay = TIMEOUTS.retryBaseDelayMs * Math.pow(2, attempt - 1);
      logger.warn('voyage', `Rate limited, retrying in ${delay}ms (attempt ${attempt}/${TIMEOUTS.retryMaxAttempts})`);
      await voyageSleep(delay);
    }
    try {
      const response = await Promise.race([
        client.embed({ input: [text], model: MODELS.embedding }),
        embeddingTimeout(TIMEOUTS.embeddingTimeoutMs),
      ]);
      return response.data[0].embedding;
    } catch (err) {
      if (isVoyageRetryable(err) && attempt < TIMEOUTS.retryMaxAttempts) continue;
      throw err;
    }
  }
}

// Redis-cached wrapper — eliminates repeated Voyage API calls for identical/similar queries.
// TTL: 10 minutes. Falls back to direct API call when Redis is unavailable.
const EMBED_CACHE_TTL_S = 600;
// Inputs longer than this never WRITE to the cache: they're the blended
// retrieval queries (command + screen text) — effectively one-shot keys that
// can never hit again, so caching them just bloats Redis and evicts entries
// that CAN repeat (short commands, extracted facts). Reads still run, so an
// identical long input somehow recurring within the TTL still hits.
const EMBED_CACHE_MAX_WRITE_CHARS = 2000;

async function getEmbedding(text, userId = null, { kind = 'document' } = {}) {
  const settings = embeddingSettings();
  const input = text.slice(0, settings.local ? settings.maxChars : TOKENS.embeddingMaxChars);
  const meter = () => {
    try { const um = require('./usageMeter'); um.meterEmbedding(userId, { endpoint: 'embedding', tokens: um.estimateTokens(input), local: settings.local }); } catch {}
  };
  if (redisClient) {
    // Key includes the embedding model id — without it, changing
    // VOYAGE_EMBEDDING_MODEL (or the default) would serve cached vectors from
    // the OLD model's space for up to the TTL: wrong geometry, silent garbage
    // similarity scores. And the kind: a self-hosted model encodes a query
    // and a stored text differently.
    const key = `embed:${settings.model}:${kind}:${crypto.createHash('sha256').update(input).digest('hex')}`;
    try {
      const hit = await redisClient.get(key);
      if (hit !== null) {
        logger.info('voyage', 'Embedding cache hit (Redis)');
        return JSON.parse(hit);
      }
    } catch { /* Redis read error — proceed to API */ }
    const embedding = await _fetchEmbeddingRaw(input, kind, settings);
    meter();
    if (input.length <= EMBED_CACHE_MAX_WRITE_CHARS) {
      redisClient.setex(key, EMBED_CACHE_TTL_S, JSON.stringify(embedding)).catch(() => {});
    }
    return embedding;
  }
  const _emb = await _fetchEmbeddingRaw(input, kind, settings);
  meter();
  return _emb;
}

// Batch embed multiple texts in a single API call — avoids rate limiting from per-chunk calls
async function getBatchEmbeddings(texts, userId = null, { kind = 'document' } = {}) {
  if (!texts.length) return [];
  const settings = embeddingSettings();
  if (settings.provider === 'tei') {
    const vectors = await teiEmbed(texts, { kind, settings });
    try {
      const um = require('./usageMeter');
      um.meterEmbedding(userId, { endpoint: 'embedding', tokens: texts.reduce((a, t) => a + um.estimateTokens(String(t).slice(0, settings.maxChars)), 0), local: true });
    } catch {}
    return vectors;
  }
  const client = getVoyageClient();
  for (let attempt = 0; attempt <= TIMEOUTS.retryMaxAttempts; attempt++) {
    if (attempt > 0) {
      const delay = TIMEOUTS.retryBaseDelayMs * Math.pow(2, attempt - 1);
      logger.warn('voyage', `Rate limited on batch, retrying in ${delay}ms (attempt ${attempt}/${TIMEOUTS.retryMaxAttempts})`);
      await voyageSleep(delay);
    }
    try {
      const response = await Promise.race([
        client.embed({ input: texts.map(t => t.slice(0, TOKENS.embeddingMaxChars)), model: MODELS.embedding }),
        embeddingTimeout(TIMEOUTS.embeddingTimeoutMs),
      ]);
      // Meter the Voyage cost (previously untracked) — counts toward the
      // per-transaction total; tiny per call ($0.12/1M tokens) but now visible.
      try {
        const um = require('./usageMeter');
        um.meterEmbedding(userId, { endpoint: 'embedding', tokens: texts.reduce((a, t) => a + um.estimateTokens(t), 0) });
      } catch {}
      return response.data.map(d => d.embedding);
    } catch (err) {
      if (isVoyageRetryable(err) && attempt < TIMEOUTS.retryMaxAttempts) continue;
      throw err;
    }
  }
}

// ── Model routing ─────────────────────────────────────────────────────────────
// fastChatCompletionStream / fastChatCompletionStreamWithHistory are the single
// entry points actionEngine.js uses. They inspect routingOpts to decide whether
// to delegate to direct Anthropic or OpenRouter.

// Through the gateway: OpenRouter, or the user's own Anthropic/OpenAI key (ADR 0022).
const { llmStream, llmStreamWithHistory, effectiveModelId } = require('./llmGateway');
const { currentLlmAuth } = require('./llmAuth');

/**
 * Pick the best model key for a query based on its domain and nature.
 *
 * Routing rationale:
 *  - GPT-4o        → code, debugging, step-by-step technical reasoning
 *  - Gemini Pro    → deep / comprehensive research, long-context analysis
 *  - Gemini Flash  → factual lookups, biography, news, quick research
 *  - Claude Sonnet → writing, academic analysis, nuanced reasoning, long conv
 *  - Claude Haiku  → fast conversational Q&A, simple transforms, default
 */
// A genuinely simple/quick message → the cheap model (Haiku) is fine. Anything
// substantive (longer, multi-sentence, or carrying reasoning/depth markers)
// falls through to Sonnet instead. This is what keeps "auto" from using Haiku as
// a blanket default while still serving quick chat cheaply.
function _looksSimple(command = '') {
  const c = (command || '').trim();
  if (!c) return true;
  if (c.length > 140) return false;
  if (c.split(/\s+/).filter(Boolean).length > 18) return false;
  if ((c.match(/[.?!]/g) || []).length > 1) return false;                 // multi-sentence
  if (/\b(why|how|explain|analy[sz]e|compare|comparison|differ|pros?|cons?|should i|best (way|approach)|strateg|plan|design|architect|review|improve|optimi[sz]e|summar|rewrite|refactor|translate|draft|evaluate|recommend|suggest|debug)\b/i.test(c)) return false;
  return true;
}

// COST ROUTING — the two historically Sonnet-bound picks (long multi-turn
// threads and writing/analysis commands) were the bulk of premium spend, yet the
// router chose Sonnet on a CHEAP signal (turn count / a single keyword) while the
// request often carried a large memory+history payload billed at Sonnet's
// $3/Mtok input. Gemini 2.5 Pro handles accumulated context and prose/analysis
// comparably at ~half the input price, so both picks route there by default.
// Flip OPENROUTER_HEAVY_MODEL_KEY=claude-sonnet to revert (or A/B on real traffic)
// with NO redeploy; an unset or unknown value falls back to gemini-pro.
const HEAVY_MODEL_KEY = OPENROUTER.models[process.env.OPENROUTER_HEAVY_MODEL_KEY]
  ? process.env.OPENROUTER_HEAVY_MODEL_KEY
  : 'gemini-pro';

// "Hard" task heuristic — Claude earns its run only on genuine reasoning over
// real substance. Gate 1: a reasoning verb (not a cheap transform like
// summarize/draft/translate). Gate 2: enough material to reason over — a long
// brief, a large ASSEMBLED payload (context + memory + history, passed in as
// payloadChars), or an explicit multi-step ask. A false positive only costs
// money (Claude on an easy task), never correctness, so tune toward under-firing
// and watch the [route] logs.
const _HARD_VERB_RE = /\b(analy[sz]e|analysis|critique|critical|evaluate|assess|compare|contrast|argue|argument|reason(?:ing)?|prove|proof|derive|debug|refactor|optimi[sz]e|design|architect|trade.?offs?|implications|why (?:does|do|is|are|should|would)|how (?:should|could|would)|step.?by.?step|walk\s*through)\b/i;

function _looksHard(command = '', payloadChars = 0) {
  const c = command || '';
  if (!_HARD_VERB_RE.test(c)) return false;                               // Gate 1: hard intent
  if (c.length > 800) return true;                                        // long, self-contained brief
  if (payloadChars > (OPENROUTER.bigContextChars || 12000)) return true;  // big material to reason over
  // explicit multi-step ask: a numbered/bulleted list AND several sentences.
  if (/(?:^|\n)\s*(?:\d+[.)]|[-*])\s+/m.test(c) && (c.match(/[.?!]/g) || []).length >= 3) return true;
  return false;                                                           // hard verb, but nothing substantial to chew on
}

// Resolver for the two heavy auto-picks (long threads + writing/analysis):
// Claude when the task is genuinely hard AND the plan allows premium, else the
// HEAVY default (Gemini Pro; OPENROUTER_HEAVY_MODEL_KEY-overridable). Free plans
// (allowPremium === false) never escalate to Claude here — _clampToPlan is the
// backstop even if they somehow did.
function _heavy(command, opts = {}) {
  if (opts.allowPremium !== false && _looksHard(command, opts.payloadChars || 0)) return 'claude-sonnet';
  return HEAVY_MODEL_KEY;
}

function _routeByDomain(command = '', historyLength = 0, opts = {}) {
  const c = command || '';

  // Interactive reply-drafting — see _REPLY_RE below (checked in _routeAuto
  // ahead of EVERY other rule, including big-context). Kept here too for
  // direct _routeByDomain callers.
  if (_REPLY_RE.test(c)) return process.env.OPENROUTER_REPLY_MODEL_KEY || 'gemini-flash';

  // Multi-turn threads — accumulated context routes to the HEAVY tier. Turn
  // count alone is a weak difficulty signal, so Sonnet is no longer automatic;
  // _heavy() escalates to Claude only when the turn is genuinely hard + premium.
  if (historyLength > 3) return _heavy(c, opts);

  // Faithful reproduction ("read this email to me", "quote it", "what does it
  // say") — the content on screen/attached must be copied EXACTLY. Flash-Lite
  // (the cheap fallthrough default) paraphrases, drops sections, and renumbers,
  // so route these to a capable model. Combined with the VERBATIM READING prompt
  // rule this makes "read this to me" reliable.
  if (/\b(read\s+(it|this|that|me|them|their|the|my|his|her|out|aloud|back|through)|read\s+(me\s+)?(the\s+|my\s+|their\s+|his\s+|her\s+)?(email|message|text|note|reply|dm|chat|thread)|what\s+does\s+(it|this|that|the\s+[\w' ]{1,30})\s+say|quote\s+(it|this|that|the|them|him|her)|verbatim|word.for.word|transcrib|type\s+(it|this|that)\s+out|full\s+text\s+of)\b/i.test(c)) {
    return 'gemini-flash';
  }

  // Code / programming / technical → GPT-4o (broadened keywords + code-shape).
  if (/\b(code|coding|debug|debugging|implement|implementation|function|method|class|object|script|program|programming|algorithm|bug|error|errors|exception|stack ?trace|traceback|syntax|compile|runtime|api|sdk|library|framework|module|package|dependency|npm|pip|variable|refactor|sql|query|database|schema|bash|shell|terminal|command ?line|git|github|docker|kubernetes|deploy|server|endpoint|webhook|regex|json|yaml|xml|html|css|typescript|javascript|node|react|vue|svelte|angular|python|java|kotlin|swift|rust|golang|ruby|php|c\+\+|c#)\b/i.test(c)
      || /[{};]|=>|<\/?[a-z][\w-]*>|\b(const|let|var|def|import|function|class|return|async|await)\b\s/.test(c)) {
    return 'gpt-4o';
  }

  // Deep / comprehensive research → Gemini Pro (huge context window).
  // Length alone is a weak signal here: dictated commands run long naturally (a
  // spoken email reply is easily 400+ chars), and the old 400-char trigger sent
  // routine paste-mode dictations to the slowest model. Only VERY long commands
  // — pasted documents, multi-paragraph briefs — imply research-grade work.
  if (/\b(comprehensive|thorough|in.?depth|everything about|full (analysis|breakdown|guide)|complete guide|deep dive|detailed (report|breakdown|analysis)|step.?by.?step|walkthrough|outline|in detail)\b/i.test(c)
      || c.length > 1200) {
    return 'gemini-pro';
  }

  // Factual lookups, biography, news, current info → Gemini Flash (broadened).
  if (/\b(who (is|are|was|were)|what (is|are|was|were)|where (is|are|was)|when (did|was|is|were)|how (much|many|old|tall|far|long)|history (of|behind)|biography|news|latest|current|recent|today|tonight|price|cost|weather|forecast|score|release date|statistics|stats|data|study|findings|published|journal|paper|survey|define|definition|meaning of|facts about|tell me about|look ?up|search for)\b/i.test(c)) {
    return 'gemini-flash';
  }

  // Writing, analysis, transforms, nuanced reasoning → HEAVY tier. Gemini Pro is
  // a frontier-class peer for prose/analysis at ~half the input price, so it's the
  // default; _heavy() escalates to Claude only when the task is genuinely hard AND
  // the plan allows premium (set OPENROUTER_HEAVY_MODEL_KEY=claude-sonnet to force
  // all of these back to Sonnet).
  if (/\b(write|essay|draft|compose|rewrite|reword|edit|proofread|summari[sz]e|paraphrase|analy[sz]e|analysis|evaluate|assess|compare|contrast|academic|philosophy|ethic|critical|nuance|reasoning|logic|persuade|argue|argument|explain why|theory|hypothesis|creative|story|poem|narrative|implications|brainstorm|ideas|plan|strategy|advice|recommend|suggest|review|improve|optimi[sz]e|translate|tone)\b/i.test(c)) {
    return _heavy(c, opts);
  }

  // Fallthrough (cost-first): nothing above matched, so this is an everyday
  // question with no writing/analysis/code/research signal. Trivial ones
  // (greetings, acks — the answer is "Hi, how can I help?") go to the CHEAPEST
  // model, Flash-Lite; everyday substantive Q&A goes to Flash. Sonnet is NOT a
  // fallthrough default anymore — it must be *earned* by a positive
  // writing/analysis signal (block above) or a long multi-turn thread, so we
  // stop paying Sonnet (or even Haiku) prices for throwaway chat.
  return _looksSimple(c) ? 'gemini-flash-lite' : 'gemini-flash';
}

/**
 * Select the OpenRouter model for a request. Everything streams through
 * OpenRouter — there is no direct-provider path.
 * Returns { id: '<openrouter slug>' }.
 *
 * @param {object} opts
 * @param {string} opts.preferredModel — 'auto' or a key of OPENROUTER.models
 * @param {string} opts.command        — raw command text (used for domain routing)
 * @param {number} opts.historyLength  — conversation turn count (used for domain routing)
 */
// Does the attached SCREEN/FILE context look like source code? Command routing
// is deaf to what's on screen, so this lets "explain this" over a code file
// still reach a code-strong model. Scored (needs several signals) to avoid
// false positives on ordinary prose.
//
// BY SHAPE, NEVER BY ENGLISH WORDS (2026-11-04). It scored keywords as words,
// so every email on screen read as code: "From: Stackwell Security
// <security@stackwell.io>" was an HTML tag, "let us know" a declaration,
// "the export launch" an export statement. Three of those make 3, and Auto
// gave the user's email replies to the code model (GPT-4o): "always sign off
// my emails with Regards and my full name, and fix this one" fixed the email
// and never saved the rule, 4 runs of 4 in the live scorecard. A keyword now
// counts only where code puts it (`let x =`, `function f(`, `def f(`, an
// import statement, `return …;`), an address in <…> is not a tag, and SQL is
// SELECT … FROM. route-code-screen.test.js holds the line: the scorecard's
// emails, notes and chats are not code, and JS, Python, HTML, SQL, Java,
// TypeScript and Go still are.
function _looksLikeCode(text = '') {
  const t = (text || '').slice(0, 4000);
  if (t.length < 40) return false;
  let s = 0;
  // Strong shapes: what code looks like and prose does not.
  const braceLines = t.split('\n').filter((l) => /[{;]\s*$/.test(l) || /^\s*}[\s;,)]*$/.test(l)).length;
  if (braceLines >= 2) s += 2;                                                                        // lines ending in { or ;, a lone }
  if (/\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*[=:;,]/.test(t)                                      // let x =
      || /\bfunction\b\s*[\w$]*\s*\(|\)\s*=>\s*[{(\w]/.test(t)                                         // function f( / ) => {
      || /^\s*(?:async\s+)?(?:def|class|struct|interface|enum|fn|func)\s+[A-Za-z_]\w*\s*[:({<]/m.test(t)  // def f( / class X:
      || /^\s*(?:import|export)\s+(?:\{|\*|default\b|type\b|[\w$]+\s*(?:,|from\b))|^\s*import\s+[\w.]+\s*;?\s*$|^\s*from\s+[\w.]+\s+import\s/m.test(t)
      || /\breturn\b[^\n.!?]*;\s*$/m.test(t)                                                           // return …;
      || /\b(?:public|private|protected)\s+(?:static\s+)?[\w<>[\],]+\s+[\w$]+\s*[({=;]/.test(t)
      || /\bvoid\s+\w+\s*\(/.test(t)) s += 2;
  const tags = t.match(/<\/?[a-z][\w-]*(?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?)*\s*\/?>/g) || [];  // a real tag: never <a@b.c> or <https://…>
  if (tags.length >= 3 || /<\/[a-z][\w-]*>/.test(t)) s += 2;
  else if (tags.length) s += 1;
  if (/\bSELECT\b[\s\S]{1,200}?\bFROM\b/.test(t) || /\bselect\s+(?:\*|[\w.]+(?:\s*,\s*[\w.]+)+)\s+from\s+\w+/.test(t)) s += 2;
  // Weak shapes: each could be prose; together with a strong one they are not.
  if (/===|!==|&&|\|\||->|::|\+\+|!=|<=|>=/.test(t)) s += 1;                                          // code operators
  if (/\b(?:if|for|while|switch|catch|foreach)\s*\([^)\n]*\)\s*[{:]/.test(t)) s += 1;                // control flow
  if (/^[ \t]{2,}\S/m.test(t)) s += 1;                                                                // indented blocks
  if (/#include|<\?php|require\(/.test(t) || /^\s*package\s+[\w.]+\s*;?\s*$/m.test(t)) s += 1;
  return s >= 3;
}

// Code editors put their name in the window-title line of the extracted screen
// text. If the user is looking at an editor, the request is about code even when
// the extraction itself doesn't "look like" code (folded regions, minimaps, and
// flat UIA dumps can defeat the shape heuristic).
const _EDITOR_TITLE_RE = /\b(Visual Studio Code|VS ?Code|Cursor|Zed|Xcode|IntelliJ|PyCharm|WebStorm|PhpStorm|Rider|CLion|GoLand|Android Studio|Sublime Text|Notepad\+\+|Neovim|NVIM|opencode)\b/i;

// Interactive reply-drafting ("summarize and write a reply", "respond to this")
// is the flow the user physically WAITS on — the paste fires only when the
// stream finishes. Flash lands the reply in 2-4s where Sonnet takes 8-12s and
// Gemini Pro 6s+ to even START. Speed IS the feature here.
//
// WIDENED to cover email-drafting phrasings that carry none of the reply
// keywords: "send an email to Bob saying…", "email her back", "shoot him an
// email", "follow up with Sarah", "let him know…". Those used to miss this
// gate and fall through _routeByDomain to the cheap tier (Flash-Lite for short
// commands) — the models that botch the REPLY CONTRACT's greeting extraction —
// which is exactly why greetings were consistent on "reply to this" and absent
// on "send an email to…". Three alternatives:
//   · the original reply keywords (plus get-back-to / follow-up / let-know)
//   · a send/draft/write/compose/shoot verb with "email" within the same
//     clause ("send Sarah a quick email", "fire off an email to the team")
//   · "email" used as the VERB with a drafting object ("email him back",
//     "email Sarah about the invoice") — but NOT "email address"/"my emails",
//     which have no verb and don't match.
const _REPLY_RE = /\b(repl(?:y|ies)|respond|write back|get back to|answer (?:this|that|the|his|her|their)\b|response to|follow(?:ing)? up with|let (?:him|her|them) know)\b|\b(?:send|sends|sending|draft|drafting|write|writing|compose|composing|shoot|fire off)\b[^.,!?\n]{0,40}\be-?mails?\b|\bemail(?:ing)?\s+(?:him|her|them|back\b|\w+\s+(?:back|about|and|that|saying|telling)\b)/i;

// Auto routing that considers the attached context, not just the command.
function _routeAuto(command = '', historyLength = 0, contextText = '', hasImage = false, opts = {}) {
  const ctx = contextText || '';
  // QuickMind Assistant (ADR 0025): the user asked QuickMind to do something on
  // their Mac and this request offers it (routes/ai.js, assistantCapabilities
  // askedFor). Nothing happens unless the reply carries its ACTION_JSON line,
  // and Flash-Lite, where a command this short falls through to, answered
  // "open textedit and type test" with "I've opened TextEdit and typed test"
  // and no line at all. Claude Haiku is a base model (no premium credits) and
  // keeps to the action format. OPENROUTER_ASSISTANT_MODEL_KEY overrides it.
  if (opts.assistantAsked) {
    const k = process.env.OPENROUTER_ASSISTANT_MODEL_KEY;
    return OPENROUTER.models[k] ? k : 'claude-haiku';
  }
  // 0) Reply-drafting beats EVERYTHING, including the big-context rule below.
  //    Route to Flash (NOT the fast-reply tier): the REPLY CONTRACT — parse
  //    "Hill, Jazmine" → greet "Jazmine", prefer thread spelling over dictation,
  //    sign only as the user — is the hardest extraction in the app, and the
  //    latency-optimized gpt-oss fast-reply tier botched it (bare "Hi,",
  //    misspelled / history-recalled names) on emails users actually send. Flash
  //    is still fast (its 1M window fits any screen dump; none of Gemini Pro's
  //    ~6s first-token), follows the ordered contract far better, and matches
  //    _routeByDomain's reply pick — the two routers now agree.
  //    OPENROUTER_REPLY_MODEL_KEY reverts (set it to fast-reply for max speed).
  if (_REPLY_RE.test(command || '')) return process.env.OPENROUTER_REPLY_MODEL_KEY || 'gemini-flash';
  // 1) Big attached context (long doc / page / PDF / large code file) → Gemini
  //    Pro: biggest window + cheapest input, strong at both prose and code.
  //    Beats stuffing tens of KB into Sonnet on a three-word command.
  if (ctx.length > (OPENROUTER.bigContextChars || 12000)) return 'gemini-pro';
  const base = _routeByDomain(command, historyLength, opts);
  // 2) The SCREEN is code (by shape, or by an editor's window title) but the
  //    command didn't say so → GPT-4o (code strength), overriding only the
  //    generic picks (never a deliberate research/technical choice already
  //    made from the command).
  if ((_looksLikeCode(ctx) || _EDITOR_TITLE_RE.test(ctx.slice(0, 3000)))
      && (base === 'claude-haiku' || base === 'claude-sonnet' || base === 'gemini-flash' || base === 'gemini-flash-lite')) {
    return 'gpt-4o';
  }
  // 3) A screenshot is attached but nothing marked the request as substantive.
  //    Flash-Lite reads images poorly and answers vision questions with
  //    excuses, so floor screenshot-carrying requests at full Flash.
  if (hasImage && base === 'gemini-flash-lite') return 'gemini-flash';
  // 4) The answering model decides what to look up (ADR 0038; routes/ai.js
  //    routingOpts.modelLookups, on while QM_MODEL_LOOKUPS is). It carries the
  //    LOOKUP field on top of every action block, and Flash-Lite dropped those
  //    blocks under it: "save a note" answered as saved, nothing was. The live
  //    scorecard, 2026-11-03, 32 requests: today 22 right every time, the new
  //    way on Flash-Lite 22, on Flash 27, every one of its misses shared with
  //    today. Floor at Flash while it is on.
  if (opts.modelLookups && base === 'gemini-flash-lite') return 'gemini-flash';
  return base;
}

function _selectModel({ preferredModel = 'auto', command = '', historyLength = 0, contextText = '', hasImage = false, payloadChars = 0, allowPremium, assistantAsked = false, modelLookups = false } = {}) {
  // Explicit model — user picked it directly in settings
  if (OPENROUTER.models[preferredModel]) {
    return { id: OPENROUTER.models[preferredModel] };
  }
  // Unrecognised non-auto value → quality default (Sonnet-class)
  if (preferredModel !== 'auto') {
    logger.warn('ai', `Unknown preferredModel "${preferredModel}" — using claude-sonnet`);
    return { id: OPENROUTER.models['claude-sonnet'] };
  }
  // Auto-routing: pick the best model for the query domain AND the on-screen content.
  const pick = _routeAuto(command, historyLength, contextText, hasImage, { payloadChars, allowPremium, assistantAsked, modelLookups });
  // One line of truth for every routing decision — when a request lands on the
  // wrong model, this shows exactly what the router saw (an empty ctx here
  // while the model got a full screen capture means the caller dropped it).
  // payload = assembled input size (ctx+memory+history); hard/prem drive the
  // Claude escalation.
  logger.info('route', `auto → ${pick} (cmd=${(command || '').length}ch h=${historyLength} ctx=${(contextText || '').length}ch payload=${payloadChars}ch prem=${allowPremium === false ? 0 : 1} hard=${_looksHard(command, payloadChars) ? 1 : 0} code=${_looksLikeCode(contextText || '')} img=${hasImage ? 1 : 0} asst=${assistantAsked ? 1 : 0} ml=${modelLookups ? 1 : 0})`);
  return { id: OPENROUTER.models[pick] };
}

// Maps OpenRouter model slugs → short display names shown in the UI think row
const _OR_DISPLAY_NAMES = {
  'anthropic/claude-haiku-4-5':   'Claude Haiku',
  'anthropic/claude-haiku-5.5':   'Claude Haiku',
  'anthropic/claude-sonnet-4-6':  'Claude Sonnet',
  'anthropic/claude-opus-5.5':    'Claude Opus',
  'openai/gpt-6.1-terra':         'GPT-6.1 Terra',
  'openai/gpt-6-luna':            'GPT-6 Luna',
  'openai/gpt-4o':                'GPT-4o',
  'google/gemini-3.8-flash':      'Gemini 3.8 Flash',
  'google/gemini-2.5-flash':      'Gemini Flash',
  'google/gemini-2.5-flash-lite': 'Gemini Flash',
  'google/gemini-2.5-pro':        'Gemini Pro',
  'openai/gpt-oss-120b':          'Fast Reply',
  'perplexity/sonar':             'Web Search',
};

function _modelDisplayName(model) {
  return _OR_DISPLAY_NAMES[model.id] || model.id.split('/').pop() || 'AI';
}
/** "Claude Opus" for an OpenRouter model id. */
function modelDisplayName(id) { return id ? _modelDisplayName({ id }) : 'AI'; }

// Live-data query in AUTO mode → use the web-search-native model (Perplexity
// Sonar) for reliable current info. Explicit user picks keep their model (the
// web plugin is bolted on instead). Returns the (possibly overridden) model.
function _maybeWebModel(model, routingOpts) {
  const autoPick = !routingOpts.preferredModel || routingOpts.preferredModel === 'auto';
  if (routingOpts.web && autoPick) {
    return { id: OPENROUTER.webModel };
  }
  return model;
}

// Plan clamp — Free (allowPremium === false) never runs a PREMIUM model, even
// though Auto routing may pick one for code/vision/web/long-context. Downgrade to
// Gemini Flash (base, vision-capable, cheap) so a Free user's cost stays base-tier
// and their credit meter reflects a base model. A web query keeps routingOpts.web,
// so the web plugin just bolts onto Flash instead of using premium Perplexity.
function _clampToPlan(model, routingOpts) {
  if (routingOpts.allowPremium === false && isPremiumModel(model.id)) {
    return { id: OPENROUTER.models['gemini-flash'], _clamped: true };
  }
  return model;
}

// A company whose admins chose a model per task (ADR 0037 addendum
// 2026-11-06, phase 2): the request's task decides the model, on the
// company's own keys. The task is the caller's (QuickDot 'quick', a meeting's
// notes 'long'), else a web answer 'web', a big attached document 'long', and
// everything else 'commands'. Without a per-task choice: the routing above.
// It runs AFTER the plan clamp: the clamp guards QuickMind's spend, and this
// runs only on the company's own key, so the admins' choice is never swapped
// for a cheaper model (QuickDot asks for no premium model of its own).
function _companyTask(model, routingOpts) {
  const auth = currentLlmAuth();
  if (!auth || auth.owner !== 'company' || !auth.models || auth.models.mode !== 'per_task') return model;
  const task = routingOpts.task
    || (routingOpts.web ? 'web'
      : (String(routingOpts.contextText || '').length > (OPENROUTER.bigContextChars || 12000) ? 'long' : 'commands'));
  const id = require('./companyModels').modelForTask(auth.models, task);
  if (!id) return model;
  logger.info('route', `company ${auth.companyId}: ${task} → ${id} (chosen by its admins)`);
  return { id };
}

// On the user's own Anthropic or OpenAI key the routed model runs as its
// counterpart there (llmModels.js), and that is the one shown and priced.
function _onUserKey(model) {
  const id = effectiveModelId(model.id);
  return id === model.id ? model : { ...model, id };
}

async function* fastChatCompletionStream(systemPrompt, userMessage, routingOpts = {}) {
  const model = _onUserKey(_companyTask(_clampToPlan(_maybeWebModel(_selectModel(routingOpts), routingOpts), routingOpts), routingOpts));
  // Carry the real model ID (__modelId) alongside the display name — cost pricing
  // is keyed by ID; the display name ("Gemini Flash") is lossy and misses the table.
  yield { __modelUsed: _modelDisplayName(model), __modelId: model.id, __clamped: !!model._clamped };
  logger.info('ai', `Routing to OpenRouter: ${model.id}${routingOpts.web ? ' +web' : ''}${model._clamped ? ' (clamped→base:free)' : ''}`);
  // reportCut: the command route hears an answer that reached its limit
  // (answerContinue.js); every other reader of this stream never sees it.
  yield* llmStream(systemPrompt, userMessage, model.id, { web: !!routingOpts.web, reportCut: !!routingOpts.reportCut });
}

async function* fastChatCompletionStreamWithHistory(systemPrompt, messages, routingOpts = {}) {
  const model = _onUserKey(_companyTask(_clampToPlan(_maybeWebModel(_selectModel(routingOpts), routingOpts), routingOpts), routingOpts));
  yield { __modelUsed: _modelDisplayName(model), __modelId: model.id, __clamped: !!model._clamped };
  logger.info('ai', `Routing to OpenRouter (history): ${model.id}${routingOpts.web ? ' +web' : ''}${model._clamped ? ' (clamped→base:free)' : ''}`);
  yield* llmStreamWithHistory(systemPrompt, messages, model.id, { web: !!routingOpts.web, reportCut: !!routingOpts.reportCut });
}

const chatCompletionWithMessages = backgroundCompletionWithMessages;

// ── Text-to-speech (Deepgram Aura) ───────────────────────────────────────────
// Synthesize spoken audio for an AI response. Uses the same Deepgram key/billing
// as transcription. Long text is split into <~1800-char chunks at sentence
// boundaries and the resulting MP3s are concatenated (MP3 frames play back fine
// joined). Returns { audio: Buffer (mp3), mime: 'audio/mpeg' }.
function _chunkForTts(text, max = 1800) {
  const chunks = [];
  let rest = String(text || '').trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf('. ', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut <= 0) cut = max;
    chunks.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1);
  }
  if (rest.trim()) chunks.push(rest.trim());
  return chunks;
}

// Find the 'data' chunk in a RIFF/WAVE buffer (header isn't always 44 bytes).
function _wavData(buf) {
  let off = 12; // skip "RIFF"<size>"WAVE"
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'data') return { start: off + 8, size, headerEnd: off + 8 };
    off += 8 + size + (size & 1);
  }
  return null;
}

// Concatenate multiple WAV buffers into one playable WAV (merge PCM, patch sizes).
function _concatWav(buffers) {
  const parsed = buffers.map(b => ({ buf: b, d: _wavData(b) })).filter(x => x.d);
  if (parsed.length === 0) return buffers[0];
  if (parsed.length === 1) return parsed[0].buf;
  const pcm = Buffer.concat(parsed.map(x => x.buf.slice(x.d.start, x.d.start + x.d.size)));
  const first = parsed[0];
  const header = Buffer.from(first.buf.slice(0, first.d.headerEnd)); // up to and incl. data size field
  header.writeUInt32LE((header.length - 8) + pcm.length, 4);  // RIFF chunk size
  header.writeUInt32LE(pcm.length, first.d.start - 4);        // data chunk size
  return Buffer.concat([header, pcm]);
}

function _auraOnce(text, model, deepgramKey) {
  const https = require('https');
  // Return WAV (linear16 PCM) — Electron/Chromium always decodes PCM WAV, whereas
  // some Electron builds lack the MP3 codec ("no supported source" on <audio>).
  // mip_opt_out: the text spoken is an AI reply, which can carry calendar
  // details, so Deepgram's Model Improvement Program must not keep it for
  // training (Google Limited Use; see providerPrivacy.js).
  const params = new URLSearchParams({ model, encoding: 'linear16', sample_rate: '24000', container: 'wav', mip_opt_out: 'true' });
  const payload = JSON.stringify({ text });
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.deepgram.com',
      path: `/v1/speak?${params.toString()}`,
      method: 'POST',
      headers: {
        'Authorization': `Token ${deepgramKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (res.statusCode !== 200) {
          reject(new Error(`Deepgram TTS ${res.statusCode}: ${buf.toString('utf8').slice(0, 300)}`));
          return;
        }
        const mime = (res.headers['content-type'] || 'audio/wav').split(';')[0].trim();
        resolve({ buf, mime });
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('TTS request timed out')));
    req.write(payload);
    req.end();
  });
}

async function synthesizeSpeech(text, opts = {}) {
  const deepgramKey = process.env.DEEPGRAM_API_KEY;
  if (!deepgramKey) throw new Error('DEEPGRAM_API_KEY not configured');
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) throw new Error('text is required');
  // Hard cap to keep cost/latency bounded (very long answers are truncated).
  const bounded = clean.slice(0, 6000);
  const model = opts.model || process.env.DEEPGRAM_TTS_MODEL || MODELS.aura || 'aura-asteria-en';
  const parts = _chunkForTts(bounded);
  logger.info('tts', `Deepgram Aura model=${model} key=${deepgramKey ? 'present' : 'MISSING'} chars=${bounded.length} chunks=${parts.length}`);
  const buffers = [];
  let mime = 'audio/wav';
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    const r = await _auraOnce(p, model, deepgramKey);
    logger.info('tts', `chunk ${i + 1}/${parts.length}: ${r.buf.length} bytes (${r.mime})`);
    buffers.push(r.buf);
    mime = r.mime || mime;
  }
  // WAV files can't be byte-concatenated (header per file) — merge PCM into one.
  const audio = buffers.length > 1 ? _concatWav(buffers) : buffers[0];
  return { audio, mime, chars: bounded.length };
}

module.exports = {
  modelDisplayName,
  transcribeAudio,
  synthesizeSpeech,
  cleanDictation,
  primeDictationCache,
  PRIME_WINDOW_MS,
  correctCommand,
  removeFillers,
  collapseDisfluencies,
  collapseRepeatedPhrases,
  collapseFillerClusters,
  applyTermCasing,
  classifyStyleContext,
  resolveStylePreset,
  applyVeryCasual,
  getEmbedding,
  getBatchEmbeddings,
  fastChatCompletionStream,
  fastChatCompletionStreamWithHistory,
  chatCompletionWithMessages,
  // Internal routing helpers — exported for unit/behavioral tests only.
  __routing: { _routeByDomain, _routeAuto, _selectModel, _looksSimple, _looksLikeCode, _looksHard, _heavy, _companyTask, _clampToPlan },
  // Internal dictation post-processing — exported for unit tests only.
  __dictation: { postProcessDictation, _capitalizeFirstAlpha, _fieldStartsFresh, DICTATION_FEW_SHOT },
};
