/* ══ STATS ══ */
export function getStats() { try { return JSON.parse(localStorage.getItem('qm_stats') || '{}'); } catch { return {}; } }
export function saveStats(s) { localStorage.setItem('qm_stats', JSON.stringify(s)); }

export function getFavs() { try { return JSON.parse(localStorage.getItem('qm_favs') || '[]'); } catch { return []; } }
export function saveFavs(l) { localStorage.setItem('qm_favs', JSON.stringify(l.slice(0, 12))); }
export function isFav(c) { return getFavs().includes((c || '').trim()); }
export function togFav(c) {
  const list = getFavs(), i = list.indexOf((c || '').trim());
  if (i >= 0) list.splice(i, 1); else list.unshift(c.trim());
  saveFavs(list);
  window.electronAPI?.syncUserData({ _favs: list }).catch(() => {});
}

// ── Cloud sync ────────────────────────────────────────────────────────────────
// Debounced: rapid commands/dictations coalesce into one upload every 5 seconds.
let _syncTimer = null;
function _scheduleCloudSync() {
  if (!window.electronAPI?.syncUserData) return;
  clearTimeout(_syncTimer);
  _syncTimer = setTimeout(() => {
    window.electronAPI.syncUserData({ _stats: getStats(), _favs: getFavs() }).catch(() => {});
  }, 5000);
}

// Cap on the persisted cumulative vocabulary set (bounds localStorage size).
const VOCAB_CAP = 8000;

// ── Running totals for Insights ───────────────────────────────────────────────
// What the Insights page draws, kept as running totals so it covers all of a
// user's time, not only the last 100 commands `history` holds. Every map is
// capped: this object is synced to the account with the rest of qm_stats.
// A map is pruned to its cap only when it reaches twice that, so a new entry
// has room to build up a count before it competes with the old ones.
const PHRASE_CAP = 300;
const WORD_CAP = 400;
const APP_CAP = 50;
const PHRASE_MAX_WORDS = 8;      // short instructions repeat; dictated prose rarely does

// Words too common to say anything about a person, for "Your words".
export const STOP_WORDS = new Set([
  'the','a','an','and','or','but','in','on','at','to','for','of','with','by','from',
  'is','it','its','this','that','i','you','we','they','he','she','my','your','our',
  'can','please','make','just','what','how','be','are','was','were',
  'have','has','had','do','does','did','will','would','could','should','may','might',
  'not','so','if','as','me','him','her','us','them','their','his','up',
  'about','more','also','then','than','when','where','which','who','there','here',
  'into','out','get','got','give','take','use','need','want','like','know','think',
  'say','go','come','see','look','let','put','set','help','tell','ask','try','keep',
  'too','all','any','some','one','two','three','four','five','no','yes','ok','okay',
  'been','being','because','these','those','them','very','really','going','gonna','yeah',
  'thing','things','something','anything','everything','other','again','still','well',
]);

/** Window titles like "file.js - Project - Visual Studio Code" → "Visual Studio Code". */
export function cleanAppName(rawTitle) {
  if (!rawTitle) return '';
  const parts = String(rawTitle).split(/\s[—-]\s/).map((p) => p.trim()).filter(Boolean);
  return (parts.length > 1 ? parts[parts.length - 1] : String(rawTitle).trim()).slice(0, 60);
}

/** How a repeated command is matched: case, spacing and end punctuation aside. */
export function phraseKey(command) {
  return String(command || '').toLowerCase().replace(/\s+/g, ' ').replace(/[\s.!?,;:]+$/, '').trim();
}

function _bump(map, key, by = 1) { map[key] = (map[key] || 0) + by; }

// Keep the `cap` largest entries once the map has grown to twice that.
function _prune(map, cap, size = (v) => v) {
  const keys = Object.keys(map);
  if (keys.length < cap * 2) return map;
  const out = {};
  for (const k of keys.sort((a, b) => size(map[b]) - size(map[a])).slice(0, cap)) out[k] = map[k];
  return out;
}

const _dayKey = (at) => at.toISOString().slice(0, 10);   // the same keys dailyCounts uses

function _recInsights(s, { intent, command, wc, app, spoken, at }) {
  const day = _dayKey(at);
  const words = wc || 0;
  if (spoken) {
    s.spokenWords = (s.spokenWords || 0) + words;
    if (!s.dailySpoken) s.dailySpoken = {};
    _bump(s.dailySpoken, day, words);
  }
  // Monday-first weekday × local hour: when in the week QuickMind gets used.
  if (!Array.isArray(s.hours) || s.hours.length !== 168) s.hours = new Array(168).fill(0);
  s.hours[((at.getDay() + 6) % 7) * 24 + at.getHours()]++;
  if (!s.dailyKinds) s.dailyKinds = {};
  if (!s.dailyKinds[day]) s.dailyKinds[day] = {};
  _bump(s.dailyKinds[day], intent || 'general');
  const appName = cleanAppName(app);
  if (appName) {
    if (!s.appWords) s.appWords = {};
    if (!s.appCmds) s.appCmds = {};
    _bump(s.appWords, appName, words || 1);
    _bump(s.appCmds, appName);
    s.appWords = _prune(s.appWords, APP_CAP);
    s.appCmds = _prune(s.appCmds, APP_CAP);
  }
  const text = String(command || '').trim();
  if (!text) return;
  if (intent !== 'dictation' && text.split(/\s+/).length <= PHRASE_MAX_WORDS) {
    const key = phraseKey(text);
    if (key.length >= 6) {
      if (!s.phrases) s.phrases = {};
      // Matched lowercased; shown as first said ("I'll", not "i'll").
      const p = s.phrases[key] || { n: 0, intent, text: text.replace(/[\s.!?,;:]+$/, '') };
      p.n += 1;
      p.intent = intent;
      s.phrases[key] = p;
      s.phrases = _prune(s.phrases, PHRASE_CAP, (v) => v.n);
    }
  }
  if (!s.wordCounts) s.wordCounts = {};
  for (const w of text.toLowerCase().match(/[a-z][a-z'-]{3,}/g) || []) {
    if (!STOP_WORDS.has(w)) _bump(s.wordCounts, w);
  }
  s.wordCounts = _prune(s.wordCounts, WORD_CAP);
}

/**
 * Stats written before the running totals existed get them once, from the
 * last 100 commands in `history`: all there is to go on. Returns true when it
 * changed `s` (the caller saves).
 */
export function upgradeStats(s) {
  if (!s || s.insightsV >= 1) return false;
  for (const h of [...(s.history || [])].reverse()) {
    _recInsights(s, {
      intent: h.intent, command: h.command, app: h.app, at: new Date(h.timestamp || Date.now()),
      wc: String(h.command || '').trim().split(/\s+/).filter(Boolean).length,
      spoken: h.intent === 'dictation',
    });
  }
  s.insightsV = 1;
  return true;
}

/**
 * A voice command is recorded as 'ai' and classified when its answer arrives
 * (onDictationResult). Move it in the running totals too.
 */
export function reclassifyCmd(s, entry, realIntent) {
  if (!entry || !realIntent || realIntent === entry.intent) return;
  const kinds = s.dailyKinds && s.dailyKinds[_dayKey(new Date(entry.timestamp || Date.now()))];
  if (kinds) {
    kinds[entry.intent] = Math.max((kinds[entry.intent] || 0) - 1, 0);
    if (!kinds[entry.intent]) delete kinds[entry.intent];
    _bump(kinds, realIntent);
  }
  const p = s.phrases && s.phrases[phraseKey(entry.command)];
  if (p) p.intent = realIntent;
}

// opts.spoken: said aloud (dictation or a voice command), for "time back".
export function recCmd(intent, command, wc, result, app, opts = {}) {
  const s = getStats(), today = new Date().toISOString().slice(0, 10);
  if (!s.firstUseDate) s.firstUseDate = Date.now();  // lifetime "started" date (not last-100)
  if (!s.dailyCounts) s.dailyCounts = {};
  s.dailyCounts[today] = (s.dailyCounts[today] || 0) + 1;
  s.allTime = (s.allTime || 0) + 1; s.wordsProcessed = (s.wordsProcessed || 0) + (wc || 0);
  if (!s.intentCounts) s.intentCounts = {};
  s.intentCounts[intent] = (s.intentCounts[intent] || 0) + 1;

  // Cumulative unique-word vocabulary (lifetime, not just the last 100 commands).
  if (command) {
    if (!Array.isArray(s.vocab)) s.vocab = [];
    if (s.vocab.length < VOCAB_CAP) {
      const seen = new Set(s.vocab);
      for (const w of command.toLowerCase().split(/\W+/)) {
        if (w.length > 1 && !seen.has(w)) {
          seen.add(w);
          if (seen.size >= VOCAB_CAP) break;
        }
      }
      s.vocab = [...seen];
    }
    s.uniqueWordCount = s.vocab.length;
  }

  upgradeStats(s);   // before this command is counted, so the backfill does not count it too
  _recInsights(s, { intent, command, wc, app, spoken: !!opts.spoken, at: new Date() });

  if (!s.history) s.history = [];
  const entry = { command, intent, timestamp: Date.now(), result: result || '' };
  if (app) entry.app = app;
  s.history.unshift(entry);
  if (s.history.length > 100) s.history = s.history.slice(0, 100);
  saveStats(s);
  _scheduleCloudSync();
  document.dispatchEvent(new CustomEvent('qm:stats-updated'));
}

// Length of the longest common subsequence of two word arrays (bounded DP).
function _lcsLen(a, b) {
  const n = a.length, m = b.length;
  if (!n || !m) return 0;
  let prev = new Array(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    const curr = new Array(m + 1).fill(0);
    const ai = a[i - 1];
    for (let j = 1; j <= m; j++) {
      curr[j] = ai === b[j - 1] ? prev[j - 1] + 1 : (prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1]);
    }
    prev = curr;
  }
  return prev[m];
}

// Track word corrections and dictionary fixes for Insights.
export function recFixes(rawText, cleanedText, dictWords) {
  if (!rawText || !cleanedText) return;
  const s = getStats();

  // Words actually changed = the count of words on the longer side that aren't part
  // of the longest common subsequence. Unlike the old positional compare, a single
  // inserted/deleted word no longer makes every following word count as "corrected".
  const rawWords = rawText.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 600);
  const cleanWords = cleanedText.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 600);
  const lcs = _lcsLen(rawWords, cleanWords);
  const corrections = Math.max(rawWords.length, cleanWords.length) - lcs;

  // A dictionary "fix" = a custom term the cleanup INTRODUCED — it's in the cleaned
  // output but was NOT already in the raw transcript (i.e. it corrected a mis-hear).
  let dictFixes = 0;
  if (dictWords && dictWords.length) {
    const cleanLower = cleanedText.toLowerCase();
    const rawLower = rawText.toLowerCase();
    for (const word of dictWords) {
      const w = (word || '').toLowerCase();
      if (w && cleanLower.includes(w) && !rawLower.includes(w)) dictFixes++;
    }
  }

  s.wordsCorrected = (s.wordsCorrected || 0) + corrections;
  s.dictionaryFixes = (s.dictionaryFixes || 0) + dictFixes;
  s.totalFixes = (s.totalFixes || 0) + corrections + dictFixes;
  saveStats(s);
}

// Track dictation speaking speed (words per minute)
export function recDictationSpeed(wordCount, durationMs) {
  if (!wordCount || !durationMs || durationMs < 1000) return; // skip <1s recordings
  const s = getStats();
  const mins = durationMs / 60000;
  const wpm = Math.round(wordCount / mins);
  if (wpm < 30 || wpm > 300) return; // outlier — skip
  if (!s.wpmSamples) s.wpmSamples = [];
  s.wpmSamples.push(wpm);
  // Keep last 200 samples
  if (s.wpmSamples.length > 200) s.wpmSamples = s.wpmSamples.slice(-200);
  // Running average
  s.avgWpm = Math.round(s.wpmSamples.reduce((a, b) => a + b, 0) / s.wpmSamples.length);
  s.totalDictationMs = (s.totalDictationMs || 0) + durationMs;
  saveStats(s);
}

export const INTENT_LABELS = { explain: 'Explain', summarize: 'Summarize', rewrite: 'Rewrite', reply: 'Reply', extract_tasks: 'Tasks', general: 'General', dictation: 'Dictation' };
export const INTENT_COLORS = { explain: 'b-explain', summarize: '', rewrite: 'b-rewrite', reply: 'b-reply', extract_tasks: 'b-extract_tasks', general: '', dictation: '' };
export const INTENT_METRIC = { explain: 'c-explain', summarize: 'c-summarize', rewrite: 'c-rewrite', reply: 'c-reply', extract_tasks: 'c-extract_tasks', general: 'c-general' };
