'use strict';

const crypto = require('crypto');
const { VoyageAIClient } = require('voyageai');
const logger = require('./logger');
const { MODELS, TOKENS, AI, PROMPTS, TIMEOUTS, COMMAND_CORRECTION, OPENROUTER, isPremiumModel } = require('./config');
const { backgroundCompletionWithMessages } = require('./llmClient');
const { client: redisClient } = require('./redis');
const { pool } = require('./db');

function logDictationPair({ userId, rawText, cleanedText, appContext, fieldContext, confidence, wordCount, skippedLlm, modelUsed, path }) {
  pool.query(
    `INSERT INTO dictation_pairs (user_id, raw_text, cleaned_text, app_context, field_context, confidence, word_count, skipped_llm, model_used, cleanup_path)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [userId || null, rawText, cleanedText, appContext || null, fieldContext || null, confidence ?? null, wordCount ?? null, skippedLlm ?? false, modelUsed || null, path || null]
  ).catch(err => logger.error('dictation-log', `Failed to log pair: ${err.message}`));
}

function embeddingTimeout(ms) {
  return new Promise((_, reject) =>
    setTimeout(() => reject(new Error(`Embedding timed out after ${ms}ms`)), ms)
  );
}

function isVoyageRetryable(err) {
  return err?.status === 429 || err?.status === 503
    || (err?.message || '').toLowerCase().includes('rate limit')
    || (err?.message || '').toLowerCase().includes('overload');
}

async function voyageSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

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


async function transcribeAudio(buffer, mimetype, opts = {}) {
  const https = require('https');
  const deepgramKey = process.env.DEEPGRAM_API_KEY;
  if (!deepgramKey) throw new Error('DEEPGRAM_API_KEY not configured');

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


const _FILLER_RE = /\b(?:uh+|um+|erm+|err|hmm+|hm)\b[,\s]*/gi;

function removeFillers(text) {
  return text.replace(_FILLER_RE, '').replace(/[ \t]{2,}/g, ' ').trim();
}

const _STUTTER_WORDS = new Set([
  'i', 'the', 'a', 'an', 'to', 'and', 'of', 'in', 'it', 'we', 'you',
  'my', 'he', 'she', 'they', 'is', 'on', 'at', 'for', 'this',
]);
const _DISFLUENCY_ENABLED = process.env.DICTATION_DISFLUENCY_ENABLED !== 'false';

function collapseDisfluencies(text) {
  if (!_DISFLUENCY_ENABLED || !text) return text;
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

const _REPEAT_PHRASE_ENABLED = process.env.DICTATION_REPEAT_PHRASE_ENABLED !== 'false';
const _REPEAT_PHRASE_MAX_WORDS = 6;

function collapseRepeatedPhrases(text) {
  if (!_REPEAT_PHRASE_ENABLED || !text) return text;
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length < 4) return text;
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
      if (match && realWords >= 2 && !/[.!?]$/.test(tokens[i + len - 1])) {
        for (let k = 0; k < len; k++) keep[i + k] = false;
        i += len;
        collapsed = true;
        break;
      }
    }
    if (!collapsed) i++;
  }

  const out = tokens.filter((_, idx) => keep[idx]).join(' ');
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

const _CLUSTER_FILLER_RE = /\b(like|basically|literally|actually|seriously|honestly|obviously|anyway|right|well|so)\b(?:\s*,?\s*\1\b)+/gi;

function collapseFillerClusters(text) {
  if (!text) return text;
  return text.replace(_CLUSTER_FILLER_RE, '$1').replace(/[ \t]{2,}/g, ' ').trim();
}

const _ONE_WORD_RE = /\b(the|this|that|which|another|each|every|any|no|only|other|same|right|wrong|next|last|new|old) 1\b/gi;
function fixSpokenOne(text) {
  if (!text) return text;
  return text
    .replace(_ONE_WORD_RE, '$1 one')
    .replace(/\b1 by 1\b/gi, 'one by one')
    .replace(/\b1 on 1\b/gi, 'one on one');
}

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


const POSTPROCESS_ENABLED = process.env.DICTATION_POSTPROCESS_ENABLED !== 'false';

const { caretPosition, capitalizeFirst, lowercaseFirst } = require('./dictationCase');
function _fieldStartsFresh(fieldContext) {
  return caretPosition(fieldContext) === 'start';
}

const _capitalizeFirstAlpha = capitalizeFirst;

function postProcessDictation(text, fieldContext = '') {
  if (!POSTPROCESS_ENABLED) return text;
  if (!text || !text.trim()) return text;

  let out = text;
  const fired = [];

  if (_fieldStartsFresh(fieldContext)) {
    const r0 = _capitalizeFirstAlpha(out);
    if (r0 !== out) { fired.push('first_cap'); out = r0; }
  }

  if (/[—–]/.test(out)) {
    let rDash = out
      .replace(/(\d)\s*[—–]\s*(\d)/g, '$1-$2')
      .replace(/\s*[—–]\s*/g, ', ')
      .replace(/([.!?;:])[ \t]*,[ \t]*/g, '$1 ')
      .replace(/,[ \t]*,/g, ',')
      .replace(/,(?=[ \t]*(?:\.{2,}|…))/g, '')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    if (rDash !== out) { fired.push('em_dash'); out = rDash; }
  }

  const r1 = out.replace(/(^|\n)(\d{1,2}) ([A-Z])/g, '$1$2. $3');
  if (r1 !== out) { fired.push('bare_numbers'); out = r1; }

  const r2a = out.replace(/([.!?])(\s*)(\d{1,2}\.\s)/g, '$1\n$3');
  const r2b = r2a.replace(/([a-z,])\s*(\d{1,2}\.\s[A-Z])/g, '$1\n$2');
  if (r2b !== out) { fired.push('smashed_numbers'); out = r2b; }

  const r3 = out.replace(/^[•*]\s/gm, '- ');
  if (r3 !== out) { fired.push('bullet_normalize'); out = r3; }

  const r4 = out.replace(/^(-|•|\*)([^\s])/gm, '$1 $2');
  if (r4 !== out) { fired.push('marker_spacing'); out = r4; }

  const r5 = out.replace(/([.!?])\s*(- [A-Z])/g, '$1\n$2');
  if (r5 !== out) { fired.push('smashed_bullets'); out = r5; }

  const r6 = out.replace(/\n{3,}/g, '\n\n');
  if (r6 !== out) { fired.push('excess_newlines'); out = r6; }

  const r7 = out.replace(/[ \t]+$/gm, '');
  if (r7 !== out) { fired.push('trailing_ws'); out = r7; }

  if (fired.length > 0) {
    logger.info('postprocess', `[postprocess] applied rules: [${fired.join(', ')}]`);
  }

  return out.trim();
}


const {
  classifyStyleContext, resolveStylePreset, applyVeryCasual, applyExcited, fieldSignal,
} = require('./styleContext');

const { repairSentenceBoundaries, applyCasualPunctuation } = require('./sentenceRepair');

const TONE_GUIDANCE = {
  formal:      'STYLE PRESET — the user chose FORMAL for this app: classify as F: unless the speech is unmistakably casual. Full capitalization and punctuation. This preference overrides the app-based tone hint above.',
  casual:      'STYLE PRESET — the user chose CASUAL for this app: classify as C: unless the speech is clearly formal/professional. This preference overrides the app-based tone hint above.',
  very_casual: 'STYLE PRESET — the user chose VERY CASUAL for this app: classify as C:. Relaxed texting style, minimal punctuation (keep question marks). This preference overrides the app-based tone hint above.',
  excited:     'STYLE PRESET — the user chose EXCITED for this app: use exclamation marks where enthusiasm fits naturally. Keep proper capitalization. This preference overrides the app-based tone hint above.',
};

const _TONE_WORD = { formal: 'formal', casual: 'casual', very_casual: 'very casual', excited: 'excited' };
function _smartStyleGuidance(styleSettings, styleContext, fieldHint) {
  const s = styleSettings && typeof styleSettings === 'object' ? styleSettings : {};
  const ctx = String(styleContext || '').trim();
  if (!ctx) return '';
  const t = (k) => _TONE_WORD[s[k]] || 'formal';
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

const DICTATION_FEW_SHOT = [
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
  { role: 'user', content: 'so um the quarterly numbers came in and uh revenue is up twelve percent from last quarter I think we should schedule a review' },
  { role: 'assistant', content: 'F: The quarterly numbers came in and revenue is up 12% from last quarter. I think we should schedule a review.' },
  { role: 'user', content: 'ill be out of office next monday through wednesday please forward any urgent items to lisa' },
  { role: 'assistant', content: 'F: I\'ll be out of office next Monday through Wednesday. Please forward any urgent items to Lisa.' },
  { role: 'user', content: 'can we uh reschedule the standup to two thirty instead of two because I have a conflict' },
  { role: 'assistant', content: 'F: Can we reschedule the standup to 2:30 instead of 2 because I have a conflict?' },
  { role: 'user', content: 'the api endpoint is returning a four oh four error when we hit slash users slash profile we need to check the route config and make sure the middleware is applied correctly' },
  { role: 'assistant', content: 'F: The API endpoint is returning a 404 error when we hit /users/profile. We need to check the route config and make sure the middleware is applied correctly.' },
  { role: 'user', content: 'we need to add pgvector support to the embeddings table and the hnsw index needs to be rebuilt after migration' },
  { role: 'assistant', content: 'F: We need to add pgvector support to the embeddings table and the HNSW index needs to be rebuilt after migration.' },
  { role: 'user', content: 'the use effect hook is firing twice because react eighteen strict mode yeah thats expected in dev' },
  { role: 'assistant', content: 'C: The useEffect hook is firing twice because React 18 strict mode — yeah that\'s expected in dev.' },
  { role: 'user', content: 'hey can you update the app context prop in quick mind so it passes the focused app name down to the dictation component' },
  { role: 'assistant', content: 'C: Hey can you update the appContext prop in QuickMind so it passes the focused app name down to the dictation component.' },
  { role: 'user', content: 'hey sarah just wanted to let you know the meeting got moved to four pm tomorrow can you confirm by end of day thanks' },
  { role: 'assistant', content: 'C: Hey Sarah,\n\nJust wanted to let you know the meeting got moved to 4 PM tomorrow. Can you confirm by end of day?\n\nThanks' },
  { role: 'user', content: 'hi team the deployment is scheduled for friday night at ten pm eastern all services will be down for approximately thirty minutes please plan accordingly best regards' },
  { role: 'assistant', content: 'F: Hi team,\n\nThe deployment is scheduled for Friday night at 10 PM Eastern. All services will be down for approximately 30 minutes. Please plan accordingly.\n\nBest regards' },
  { role: 'user', content: 'there are three things we need to fix before the release first the login page is broken on mobile second the export button throws an error and third the dark mode colors are wrong' },
  { role: 'assistant', content: 'F: There are three things we need to fix before the release:\n\n1. The login page is broken on mobile.\n2. The export button throws an error.\n3. The dark mode colors are wrong.' },
  { role: 'user', content: "again it said it saved my changes but I don't see anything saved 1 is not showing me the confirmation and 2, when I reopen the page, the old version is still there" },
  { role: 'assistant', content: "C: Again, it said it saved my changes, but I don't see anything saved:\n\n1. It's not showing me the confirmation.\n2. When I reopen the page, the old version is still there." },
  { role: 'user', content: 'for the offsite the things we still need are a venue near the office a caterer and someone to run the projector' },
  { role: 'assistant', content: 'F: For the offsite, the things we still need are:\n\n- A venue near the office\n- A caterer\n- Someone to run the projector' },
  { role: 'user', content: 'do you have time to review the pull request today or should I ask someone else' },
  { role: 'assistant', content: 'C: Do you have time to review the pull request today, or should I ask someone else?' },
  { role: 'user', content: 'so the BLE tests came back clean all units passed we think the elevated readings last week were just charger interference on the other hand the firmware update is still blocked because legal needs to sign off on the new OTA terms' },
  { role: 'assistant', content: 'F: The BLE tests came back clean — all units passed. We think the elevated readings last week were just charger interference.\n\nOn the other hand, the firmware update is still blocked because legal needs to sign off on the new OTA terms.' },
  { role: 'user', content: "it's literally just a matter of having them open up the link They have to follow the email where they gotta go and download the earn the app, or install the drivers, and then run it as open login and that's pretty much it really" },
  { role: 'assistant', content: "C: It's literally just a matter of having them open up the link.\n\nThey have to follow the email, go through the download, open the app, and then install the drivers.\n\nRun it as admin, and that's pretty much it, really." },
  { role: 'user', content: 'hey quick heads up the staging build is broken if you need to test anything use prod-mirror instead ill fix it this afternoon' },
  { role: 'assistant', content: 'C: Hey quick heads up — the staging build is broken. If you need to test anything, use prod-mirror instead. I\'ll fix it this afternoon.' },
  { role: 'user', content: 'can you send the invoice to bob no sorry to alice by end of day' },
  { role: 'assistant', content: 'C: Can you send the invoice to Alice by end of day?' },
  { role: 'user', content: 'lets meet at three uh actually four thirty works better for me' },
  { role: 'assistant', content: 'C: Let\'s meet at 4:30, that works better for me.' },
  { role: 'user', content: 'i was thinking we could um you know what just go ahead and merge it' },
  { role: 'assistant', content: 'C: Just go ahead and merge it.' },
  { role: 'user', content: 'make the top header text smaller so that the video becomes larger because the video right now is too big or actually not too big too small' },
  { role: 'assistant', content: 'F: Make the top header text smaller so that the video becomes larger, because the video right now is too small.' },
  { role: 'user', content: 'i had a turkey sandwich for dinner actually no a peanut butter sandwich for dinner' },
  { role: 'assistant', content: 'C: I had a peanut butter sandwich for dinner.' },
  { role: 'user', content: 'lets have lunch on tuesday actually no scratch that wednesday and lets meet up at 10 at 11' },
  { role: 'assistant', content: 'C: Let\'s have lunch on Wednesday and let\'s meet up at 11.' },
  { role: 'user', content: 'lets have a meeting on sunday i mean monday' },
  { role: 'assistant', content: 'C: Let\'s have a meeting on Monday.' },
  { role: 'user', content: 'i had peanut butter and jelly for lunch i mean dinner' },
  { role: 'assistant', content: 'C: I had peanut butter and jelly for dinner.' },
  { role: 'user', content: 'i had like two or three 3 eggs today or actually no i have 1 egg today' },
  { role: 'assistant', content: 'C: I had 1 egg today.' },
  { role: 'user', content: 'the file is in the downloads folder no wait the desktop folder can you grab it' },
  { role: 'assistant', content: 'C: The file is in the desktop folder, can you grab it?' },
  { role: 'user', content: 'i mean its not the end of the world we can actually ship it next week' },
  { role: 'assistant', content: 'C: I mean, it\'s not the end of the world. We can actually ship it next week.' },
];

const PRIME_WINDOW_MS = 4 * 60 * 1000;
let _primedAt = 0;
let _priming  = false;

async function primeDictationCache() {
  const now = Date.now();
  if (_priming || now - _primedAt < PRIME_WINDOW_MS) return false;
  _priming  = true;
  _primedAt = now;
  try {
    await backgroundCompletionWithMessages([PROMPTS.dictationCleanup], [
      ...DICTATION_FEW_SHOT,
      { role: 'user', content: 'ok' },
    ], {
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


const { hasSelfCorrectionCue, hasListCue } = require('./dictationCues');
const { cleanupMaxTokens } = require('./dictationRoom');
const { checkCleanup } = require('./dictationSafety');

async function cleanDictation(rawText, appContext, dictionaryWords, opts = {}) {
  const { fieldContext = '', recentDictation = [], confidence = 1, userId } = opts;
  if (!rawText || !rawText.trim()) return rawText;

  const style = resolveStylePreset(opts.styleSettings, opts.styleContext || appContext, fieldContext);

  if (style.cleanup === 'none') {
    logDictationPair({ userId, rawText, cleanedText: rawText, appContext, fieldContext, confidence, wordCount: rawText.split(/\s+/).length, skippedLlm: true, modelUsed: null, path: 'style_none' });
    return rawText;
  }

  const cleanedFillers = fixSpokenOne(collapseFillerClusters(collapseRepeatedPhrases(collapseDisfluencies(removeFillers(rawText))))).trim();

  const wordCount = cleanedFillers.split(/\s+/).length;
  const hasStructuralCues = /\b(first|second|third|fourth|one|two|three|four|number|bullet|couple of things|few things|things to|steps to|here'?s what|there are)\b|\d+(?:st|nd|rd|th)\b/i.test(cleanedFillers)
    || hasListCue(cleanedFillers);
  const hasDisfluencyCues = hasSelfCorrectionCue(rawText);
  const isShortAndClean = style.cleanup === 'light'
    || (style.cleanup !== 'high' && wordCount <= AI.dictationFastMaxWords && confidence >= 0.90 && !hasStructuralCues && !hasDisfluencyCues);

  if (isShortAndClean) {
    logger.info('dictation', `[cleanup] Fast path — ${wordCount} words, confidence ${confidence.toFixed(2)}, skipping LLM`);
    let fast = repairSentenceBoundaries(cleanedFillers);

    if (caretPosition(fieldContext) === 'continue') fast = lowercaseFirst(fast);

    if (style.tone === 'excited') {
      fast = applyExcited(fast);
    } else if (style.tone === 'casual' || style.tone === 'very_casual') {
      fast = applyCasualPunctuation(fast);

      if (style.tone === 'very_casual') fast = applyVeryCasual(fast);
    }

    fast = applyTermCasing(fast, dictionaryWords);

    const fastResult = postProcessDictation(fast, fieldContext);
    logDictationPair({ userId, rawText, cleanedText: fastResult, appContext, fieldContext, confidence, wordCount, skippedLlm: true, modelUsed: null, path: 'fast' });
    return fastResult;
  }

  const preProcessed = cleanedFillers.replace(/\.(\s+|$)/g, '$1').trim();

  const fallbackText = repairSentenceBoundaries(cleanedFillers);


  const stablePrompt = PROMPTS.dictationCleanup;
  let systemPrompt = '';

  if (fieldContext && fieldContext.trim()) {
    systemPrompt += `\n\nFIELD CONTEXT — text already typed in the input field before the cursor (continue naturally from here, match the tone and style, do NOT repeat this text):
"""
${fieldContext.trim().slice(-400)}
"""`;
  }

  if (recentDictation && recentDictation.length > 0) {
    systemPrompt += `\n\nRECENT DICTATION — what the user dictated moments ago (maintain continuity, don't repeat greetings or closings already said):
${recentDictation.map(d => `• ${d.slice(0, 200)}`).join('\n')}`;
  }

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

  const _smartGuidance = _smartStyleGuidance(opts.styleSettings, opts.styleContext, fieldSignal(fieldContext));
  if (_smartGuidance) {
    systemPrompt += `\n\n${_smartGuidance}`;
  } else if (style.tone && TONE_GUIDANCE[style.tone]) {
    systemPrompt += `\n\n${TONE_GUIDANCE[style.tone]}`;
  }
  if (style.cleanup === 'high') {
    systemPrompt += `\n\nCLEANUP LEVEL: HIGH — the user wants polished output. Rewrite for brevity: tighten wording, drop redundancy and hedges, while preserving meaning, tone, and every concrete detail (names, numbers, dates).`;
  }

  const _rules = Array.isArray(opts.writingRules) ? opts.writingRules : [];
  if (_rules.length) {
    systemPrompt += `\n\nUSER RULES (apply the writing/formatting ones only) — the user has standing rules. While cleaning up THIS text, apply only the ones about wording, punctuation, spelling, capitalization, formatting, or signoff. IGNORE any rule about how the assistant addresses the user, response length, or reply tone — this is the user's own dictated text, not your reply, so never add a name/greeting or change their meaning:\n${_rules.map(r => `• ${r.name}: ${r.instructions}`).join('\n')}`;
  }

  if (dictionaryWords && dictionaryWords.length > 0) {
    systemPrompt += `\n\nCustom dictionary — use these exact spellings when the speaker says these words: ${dictionaryWords.join(', ')}`;
  }


  function parseCleanupResponse(raw, fallback) {
    let tone = 'F';
    let cleaned = raw;
    const prefixMatch = raw.match(/^([CF]):\s*/);
    if (prefixMatch) {
      tone = prefixMatch[1];
      cleaned = raw.slice(prefixMatch[0].length);
    }
    logger.info('dictation', `[cleanup] Tone: ${tone === 'C' ? 'casual' : 'formal'} | "${cleaned.slice(0, 60)}"`);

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
    cleaned = repairSentenceBoundaries(cleaned);
    if (tone === 'C') {
      cleaned = applyCasualPunctuation(cleaned);
    }
    if (style.tone === 'very_casual') cleaned = applyVeryCasual(cleaned);
    cleaned = applyTermCasing(cleaned, dictionaryWords);
    return { text: postProcessDictation(cleaned, fieldContext), rejected: false };
  }

  try {
    const _perRequest = systemPrompt
      ? `${systemPrompt.trim()}\n\n---\nClean up the following, applying everything above:\n`
      : '';
    const _t0 = Date.now();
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
      _answer.catch(() => {});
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
    logger.info('dictation', `[cleanup] ${OPENROUTER.models['dictation']} answered in ${Date.now() - _t0}ms (${wordCount} words)`);
    const { text: result, rejected: safetyRejected } = parseCleanupResponse(raw, fallbackText);
    logDictationPair({ userId, rawText, cleanedText: result, appContext, fieldContext, confidence, wordCount, skippedLlm: false, modelUsed: OPENROUTER.models['dictation'], path: safetyRejected ? 'safety_reject' : 'llm_haiku' });
    return result;
  } catch {
    logDictationPair({ userId, rawText, cleanedText: fallbackText, appContext, fieldContext, confidence, wordCount, skippedLlm: false, modelUsed: 'error', path: 'error' });
    return postProcessDictation(fallbackText, fieldContext);
  }
}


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

const { embeddingSettings, teiEmbed } = require('./embeddings');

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

const EMBED_CACHE_TTL_S = 600;
const EMBED_CACHE_MAX_WRITE_CHARS = 2000;

async function getEmbedding(text, userId = null, { kind = 'document' } = {}) {
  const settings = embeddingSettings();
  const input = text.slice(0, settings.local ? settings.maxChars : TOKENS.embeddingMaxChars);
  const meter = () => {
    try { const um = require('./usageMeter'); um.meterEmbedding(userId, { endpoint: 'embedding', tokens: um.estimateTokens(input), local: settings.local }); } catch {}
  };
  if (redisClient) {
    const key = `embed:${settings.model}:${kind}:${crypto.createHash('sha256').update(input).digest('hex')}`;
    try {
      const hit = await redisClient.get(key);
      if (hit !== null) {
        logger.info('voyage', 'Embedding cache hit (Redis)');
        return JSON.parse(hit);
      }
    } catch { }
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


const { llmStream, llmStreamWithHistory, effectiveModelId } = require('./llmGateway');
const { currentLlmAuth } = require('./llmAuth');

function _looksSimple(command = '') {
  const c = (command || '').trim();
  if (!c) return true;
  if (c.length > 140) return false;
  if (c.split(/\s+/).filter(Boolean).length > 18) return false;
  if ((c.match(/[.?!]/g) || []).length > 1) return false;
  if (/\b(why|how|explain|analy[sz]e|compare|comparison|differ|pros?|cons?|should i|best (way|approach)|strateg|plan|design|architect|review|improve|optimi[sz]e|summar|rewrite|refactor|translate|draft|evaluate|recommend|suggest|debug)\b/i.test(c)) return false;
  return true;
}

const HEAVY_MODEL_KEY = OPENROUTER.models[process.env.OPENROUTER_HEAVY_MODEL_KEY]
  ? process.env.OPENROUTER_HEAVY_MODEL_KEY
  : 'gemini-pro';

const _HARD_VERB_RE = /\b(analy[sz]e|analysis|critique|critical|evaluate|assess|compare|contrast|argue|argument|reason(?:ing)?|prove|proof|derive|debug|refactor|optimi[sz]e|design|architect|trade.?offs?|implications|why (?:does|do|is|are|should|would)|how (?:should|could|would)|step.?by.?step|walk\s*through)\b/i;

function _looksHard(command = '', payloadChars = 0) {
  const c = command || '';
  if (!_HARD_VERB_RE.test(c)) return false;
  if (c.length > 800) return true;
  if (payloadChars > (OPENROUTER.bigContextChars || 12000)) return true;
  if (/(?:^|\n)\s*(?:\d+[.)]|[-*])\s+/m.test(c) && (c.match(/[.?!]/g) || []).length >= 3) return true;
  return false;
}

function _heavy(command, opts = {}) {
  if (opts.allowPremium !== false && _looksHard(command, opts.payloadChars || 0)) return 'claude-sonnet';
  return HEAVY_MODEL_KEY;
}

function _routeByDomain(command = '', historyLength = 0, opts = {}) {
  const c = command || '';

  if (_REPLY_RE.test(c)) return process.env.OPENROUTER_REPLY_MODEL_KEY || 'gemini-flash';

  if (historyLength > 3) return _heavy(c, opts);

  if (/\b(read\s+(it|this|that|me|them|their|the|my|his|her|out|aloud|back|through)|read\s+(me\s+)?(the\s+|my\s+|their\s+|his\s+|her\s+)?(email|message|text|note|reply|dm|chat|thread)|what\s+does\s+(it|this|that|the\s+[\w' ]{1,30})\s+say|quote\s+(it|this|that|the|them|him|her)|verbatim|word.for.word|transcrib|type\s+(it|this|that)\s+out|full\s+text\s+of)\b/i.test(c)) {
    return 'gemini-flash';
  }

  if (/\b(code|coding|debug|debugging|implement|implementation|function|method|class|object|script|program|programming|algorithm|bug|error|errors|exception|stack ?trace|traceback|syntax|compile|runtime|api|sdk|library|framework|module|package|dependency|npm|pip|variable|refactor|sql|query|database|schema|bash|shell|terminal|command ?line|git|github|docker|kubernetes|deploy|server|endpoint|webhook|regex|json|yaml|xml|html|css|typescript|javascript|node|react|vue|svelte|angular|python|java|kotlin|swift|rust|golang|ruby|php|c\+\+|c#)\b/i.test(c)
      || /[{};]|=>|<\/?[a-z][\w-]*>|\b(const|let|var|def|import|function|class|return|async|await)\b\s/.test(c)) {
    return 'gpt-4o';
  }

  if (/\b(comprehensive|thorough|in.?depth|everything about|full (analysis|breakdown|guide)|complete guide|deep dive|detailed (report|breakdown|analysis)|step.?by.?step|walkthrough|outline|in detail)\b/i.test(c)
      || c.length > 1200) {
    return 'gemini-pro';
  }

  if (/\b(who (is|are|was|were)|what (is|are|was|were)|where (is|are|was)|when (did|was|is|were)|how (much|many|old|tall|far|long)|history (of|behind)|biography|news|latest|current|recent|today|tonight|price|cost|weather|forecast|score|release date|statistics|stats|data|study|findings|published|journal|paper|survey|define|definition|meaning of|facts about|tell me about|look ?up|search for)\b/i.test(c)) {
    return 'gemini-flash';
  }

  if (/\b(write|essay|draft|compose|rewrite|reword|edit|proofread|summari[sz]e|paraphrase|analy[sz]e|analysis|evaluate|assess|compare|contrast|academic|philosophy|ethic|critical|nuance|reasoning|logic|persuade|argue|argument|explain why|theory|hypothesis|creative|story|poem|narrative|implications|brainstorm|ideas|plan|strategy|advice|recommend|suggest|review|improve|optimi[sz]e|translate|tone)\b/i.test(c)) {
    return _heavy(c, opts);
  }

  return _looksSimple(c) ? 'gemini-flash-lite' : 'gemini-flash';
}

function _looksLikeCode(text = '') {
  const t = (text || '').slice(0, 4000);
  if (t.length < 40) return false;
  let s = 0;
  const braceLines = t.split('\n').filter((l) => /[{;]\s*$/.test(l) || /^\s*}[\s;,)]*$/.test(l)).length;
  if (braceLines >= 2) s += 2;
  if (/\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*[=:;,]/.test(t)
      || /\bfunction\b\s*[\w$]*\s*\(|\)\s*=>\s*[{(\w]/.test(t)
      || /^\s*(?:async\s+)?(?:def|class|struct|interface|enum|fn|func)\s+[A-Za-z_]\w*\s*[:({<]/m.test(t)
      || /^\s*(?:import|export)\s+(?:\{|\*|default\b|type\b|[\w$]+\s*(?:,|from\b))|^\s*import\s+[\w.]+\s*;?\s*$|^\s*from\s+[\w.]+\s+import\s/m.test(t)
      || /\breturn\b[^\n.!?]*;\s*$/m.test(t)
      || /\b(?:public|private|protected)\s+(?:static\s+)?[\w<>[\],]+\s+[\w$]+\s*[({=;]/.test(t)
      || /\bvoid\s+\w+\s*\(/.test(t)) s += 2;
  const tags = t.match(/<\/?[a-z][\w-]*(?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?)*\s*\/?>/g) || [];
  if (tags.length >= 3 || /<\/[a-z][\w-]*>/.test(t)) s += 2;
  else if (tags.length) s += 1;
  if (/\bSELECT\b[\s\S]{1,200}?\bFROM\b/.test(t) || /\bselect\s+(?:\*|[\w.]+(?:\s*,\s*[\w.]+)+)\s+from\s+\w+/.test(t)) s += 2;
  if (/===|!==|&&|\|\||->|::|\+\+|!=|<=|>=/.test(t)) s += 1;
  if (/\b(?:if|for|while|switch|catch|foreach)\s*\([^)\n]*\)\s*[{:]/.test(t)) s += 1;
  if (/^[ \t]{2,}\S/m.test(t)) s += 1;
  if (/#include|<\?php|require\(/.test(t) || /^\s*package\s+[\w.]+\s*;?\s*$/m.test(t)) s += 1;
  return s >= 3;
}

const _EDITOR_TITLE_RE = /\b(Visual Studio Code|VS ?Code|Cursor|Zed|Xcode|IntelliJ|PyCharm|WebStorm|PhpStorm|Rider|CLion|GoLand|Android Studio|Sublime Text|Notepad\+\+|Neovim|NVIM|opencode)\b/i;

const _REPLY_RE = /\b(repl(?:y|ies)|respond|write back|get back to|answer (?:this|that|the|his|her|their)\b|response to|follow(?:ing)? up with|let (?:him|her|them) know)\b|\b(?:send|sends|sending|draft|drafting|write|writing|compose|composing|shoot|fire off)\b[^.,!?\n]{0,40}\be-?mails?\b|\bemail(?:ing)?\s+(?:him|her|them|back\b|\w+\s+(?:back|about|and|that|saying|telling)\b)/i;

function _routeAuto(command = '', historyLength = 0, contextText = '', hasImage = false, opts = {}) {
  const ctx = contextText || '';
  if (opts.assistantAsked) {
    const k = process.env.OPENROUTER_ASSISTANT_MODEL_KEY;
    return OPENROUTER.models[k] ? k : 'claude-haiku';
  }
  if (_REPLY_RE.test(command || '')) return process.env.OPENROUTER_REPLY_MODEL_KEY || 'gemini-flash';
  if (ctx.length > (OPENROUTER.bigContextChars || 12000)) return 'gemini-pro';
  const base = _routeByDomain(command, historyLength, opts);
  if ((_looksLikeCode(ctx) || _EDITOR_TITLE_RE.test(ctx.slice(0, 3000)))
      && (base === 'claude-haiku' || base === 'claude-sonnet' || base === 'gemini-flash' || base === 'gemini-flash-lite')) {
    return 'gpt-4o';
  }
  if (hasImage && base === 'gemini-flash-lite') return 'gemini-flash';
  if (opts.modelLookups && base === 'gemini-flash-lite') return 'gemini-flash';
  return base;
}

function _selectModel({ preferredModel = 'auto', command = '', historyLength = 0, contextText = '', hasImage = false, payloadChars = 0, allowPremium, assistantAsked = false, modelLookups = false } = {}) {
  if (OPENROUTER.models[preferredModel]) {
    return { id: OPENROUTER.models[preferredModel] };
  }
  if (preferredModel !== 'auto') {
    logger.warn('ai', `Unknown preferredModel "${preferredModel}" — using claude-sonnet`);
    return { id: OPENROUTER.models['claude-sonnet'] };
  }
  const pick = _routeAuto(command, historyLength, contextText, hasImage, { payloadChars, allowPremium, assistantAsked, modelLookups });
  logger.info('route', `auto → ${pick} (cmd=${(command || '').length}ch h=${historyLength} ctx=${(contextText || '').length}ch payload=${payloadChars}ch prem=${allowPremium === false ? 0 : 1} hard=${_looksHard(command, payloadChars) ? 1 : 0} code=${_looksLikeCode(contextText || '')} img=${hasImage ? 1 : 0} asst=${assistantAsked ? 1 : 0} ml=${modelLookups ? 1 : 0})`);
  return { id: OPENROUTER.models[pick] };
}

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
function modelDisplayName(id) { return id ? _modelDisplayName({ id }) : 'AI'; }

function _maybeWebModel(model, routingOpts) {
  const autoPick = !routingOpts.preferredModel || routingOpts.preferredModel === 'auto';
  if (routingOpts.web && autoPick) {
    return { id: OPENROUTER.webModel };
  }
  return model;
}

function _clampToPlan(model, routingOpts) {
  if (routingOpts.allowPremium === false && isPremiumModel(model.id)) {
    return { id: OPENROUTER.models['gemini-flash'], _clamped: true };
  }
  return model;
}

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

function _onUserKey(model) {
  const id = effectiveModelId(model.id);
  return id === model.id ? model : { ...model, id };
}

async function* fastChatCompletionStream(systemPrompt, userMessage, routingOpts = {}) {
  const model = _onUserKey(_companyTask(_clampToPlan(_maybeWebModel(_selectModel(routingOpts), routingOpts), routingOpts), routingOpts));
  yield { __modelUsed: _modelDisplayName(model), __modelId: model.id, __clamped: !!model._clamped };
  logger.info('ai', `Routing to OpenRouter: ${model.id}${routingOpts.web ? ' +web' : ''}${model._clamped ? ' (clamped→base:free)' : ''}`);
  yield* llmStream(systemPrompt, userMessage, model.id, { web: !!routingOpts.web, reportCut: !!routingOpts.reportCut });
}

async function* fastChatCompletionStreamWithHistory(systemPrompt, messages, routingOpts = {}) {
  const model = _onUserKey(_companyTask(_clampToPlan(_maybeWebModel(_selectModel(routingOpts), routingOpts), routingOpts), routingOpts));
  yield { __modelUsed: _modelDisplayName(model), __modelId: model.id, __clamped: !!model._clamped };
  logger.info('ai', `Routing to OpenRouter (history): ${model.id}${routingOpts.web ? ' +web' : ''}${model._clamped ? ' (clamped→base:free)' : ''}`);
  yield* llmStreamWithHistory(systemPrompt, messages, model.id, { web: !!routingOpts.web, reportCut: !!routingOpts.reportCut });
}

const chatCompletionWithMessages = backgroundCompletionWithMessages;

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

function _wavData(buf) {
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'data') return { start: off + 8, size, headerEnd: off + 8 };
    off += 8 + size + (size & 1);
  }
  return null;
}

function _concatWav(buffers) {
  const parsed = buffers.map(b => ({ buf: b, d: _wavData(b) })).filter(x => x.d);
  if (parsed.length === 0) return buffers[0];
  if (parsed.length === 1) return parsed[0].buf;
  const pcm = Buffer.concat(parsed.map(x => x.buf.slice(x.d.start, x.d.start + x.d.size)));
  const first = parsed[0];
  const header = Buffer.from(first.buf.slice(0, first.d.headerEnd));
  header.writeUInt32LE((header.length - 8) + pcm.length, 4);
  header.writeUInt32LE(pcm.length, first.d.start - 4);
  return Buffer.concat([header, pcm]);
}

function _auraOnce(text, model, deepgramKey) {
  const https = require('https');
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
  __routing: { _routeByDomain, _routeAuto, _selectModel, _looksSimple, _looksLikeCode, _looksHard, _heavy, _companyTask, _clampToPlan },
  __dictation: { postProcessDictation, _capitalizeFirstAlpha, _fieldStartsFresh, DICTATION_FEW_SHOT },
};
