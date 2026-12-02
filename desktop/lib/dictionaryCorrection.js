'use strict';


const { ipcMain } = require('electron');
const state = require('./appState');
const {
  splitWords,
  isMidEdit,
  pickBestFieldText,
  midEditPair,
  isSpeakableTerm,
  SHORT_DICTATION_WORDS,
  closestSpan,
  mergedRuns,
  caseFixes,
} = require('./fieldSnapshot');

const CORRECTION_TTL_MS = 120_000;
const POLL_INTERVAL_MS  = 3000;
const TYPING_DEBOUNCE_MS = 300;
const MID_EDIT_RETRY_MS  = 250;

function _desc(s) {
  if (!s) return '(empty)';
  const t = String(s);
  return `${t.length}ch "${t.length > 40 ? '…' + t.slice(-40) : t}"`;
}

let _store = null;
let _addDictionaryWord = null;
let _pollTimer = null;
let _typingTimer = null;
let _lastFieldSnapshot = '';
const _suppressedWords = new Set();

function _suggest({ word, was, kind, id, from }) {
  const isRule = kind === 'substitution';
  const quoted = `“${word}”`;
  try {
    require('../ipc/pill').notify({
      tier: 'actionable',
      title: (isRule ? 'Spell that as ' : 'Add ') + quoted + (isRule ? '?' : ' to your dictionary?'),
      em: quoted,
      ...(was ? { sub: `heard as “${was}”` } : {}),
      expiresIn: 10000,
      key: 'dict-suggest:' + word,
      actions: [{ id: 'add', label: 'Add', primary: true }],
    }, (action) => {
      if (action !== 'add') return;
      if (isRule) _commitSubstitution({ id, from, word });
      else _commitAdd({ word, was, subFrom: from });
    });
  } catch (e) {
    console.log('[Dictionary] could not offer the suggestion:', e && e.message);
  }
}

async function _commitAdd({ word, was, subFrom }) {
  try {
    const words = _store.get('dictionary', []);
    if (words.some((w) => w.word.toLowerCase() === word.toLowerCase())) {
      console.log(`[Dictionary] "${word}" is already there — nothing to do`);
      return;
    }
    const entry = {
      id: `local_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      word,
      created_at: new Date().toISOString(),
      autoLearned: true,
      ...(subFrom ? { from: subFrom } : {}),
    };
    _store.set('dictionary', [entry, ...words]);
    _noteAdded({ word });
    console.log(`[Dictionary] Added on request: "${word}" (heard as: "${was}")${subFrom ? ` [substitution: "${subFrom}" → "${word}"]` : ''}`);

    if (_addDictionaryWord) {
      try {
        const serverEntry = await _addDictionaryWord(word, subFrom || undefined);
        if (serverEntry) {
          _noteAdded({ id: serverEntry.id, word });
          const updated = _store.get('dictionary', []);
          _store.set('dictionary', updated.map((w) => (w.id === entry.id
            ? { ...serverEntry, autoLearned: true, ...(subFrom ? { from: subFrom } : {}) }
            : w)));
        }
      } catch { }
    }
    _announceDictionaryChanged();
  } catch (e) {
    console.log('[Dictionary] add failed:', e && e.message);
  }
}

function _commitSubstitution({ id, from, word }) {
  try {
    const words = _store.get('dictionary', []);
    const hit = words.find((w) => w.id === id);
    if (!hit || !from || hit.from === from) return;
    hit.from = from;
    _store.set('dictionary', words);
    console.log(`[Dictionary] Substitution added on request: "${from}" → "${hit.word || word}"`);
    if (_addDictionaryWord && hit.id && !String(hit.id).startsWith('local_')) {
      Promise.resolve(_addDictionaryWord(hit.word || word, from)).catch(() => { });
    }
    _announceDictionaryChanged();
  } catch (e) {
    console.log('[Dictionary] substitution failed:', e && e.message);
  }
}


function _clearSubstitution(id) {
  try {
    const words = _store.get('dictionary', []);
    const hit = words.find((w) => w.id === id);
    if (!hit || !hit.from) return { success: false };
    const was = hit.from;
    delete hit.from;
    _store.set('dictionary', words);
    console.log(`[Dictionary] Removed substitution "${was}" → "${hit.word}"`);
    _announceDictionaryChanged();
    return { success: true };
  } catch (e) {
    console.log('[Dictionary] clear-substitution failed:', e && e.message);
    return { success: false };
  }
}

function _noteAdded({ id, word }) {
  try {
    const note = state.noteDictionaryWordAdded;
    if (typeof note === 'function') note({ id, word });
  } catch (e) {
    console.log('[Dictionary] could not clear a pending deletion:', e && e.message);
  }
}

function _announceDictionaryChanged() {
  try {
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.mainWindow.webContents.send('dictionary-changed');
    }
  } catch { }
}


function init({ store, addDictionaryWord }) {
  _store = store;
  _addDictionaryWord = addDictionaryWord;

  try {
    const { uIOhook } = require('uiohook-napi');
    uIOhook.on('keydown', _onKeyActivity);
  } catch (e) {
    console.warn('[Dictionary] keystroke hook unavailable:', e.message);
  }

  ipcMain.handle('dictionary:suppress', (_, { word }) => {
    if (word) {
      _suppressedWords.add(word.toLowerCase());
      console.log(`[Dictionary] Suppressed: "${word}"`);
    }
    return { success: true };
  });

  ipcMain.handle('dictionary:clear-substitution', (_, { id }) => _clearSubstitution(id));

  ipcMain.on('_dict-enter-pressed', async () => {
    if (!state.lastDictationPaste) return;
    _stopPolling();
    const last = state.lastDictationPaste;
    state.lastDictationPaste = null;

    const cached = _lastFieldSnapshot;
    _lastFieldSnapshot = '';
    if (_typingTimer) { clearTimeout(_typingTimer); _typingTimer = null; }

    let live = '';
    try { live = await _readFieldText(); } catch {}
    let snapshot = pickBestFieldText([live, cached], last.text);

    console.log(`[Dictionary] field readings — live: ${_desc(live)}, cached: ${_desc(cached)} → using ${_desc(snapshot)}`);

    if (snapshot && isMidEdit(snapshot, last.text)) {
      await new Promise((r) => setTimeout(r, MID_EDIT_RETRY_MS));
      let again = '';
      try { again = await _readFieldText(); } catch {}
      const settled = pickBestFieldText([again, live, cached], last.text);
      console.log(`[Dictionary] reading looked mid-edit — re-read gave ${_desc(again)} → using ${_desc(settled)}`);
      snapshot = settled;
    }

    if (last && last.text && snapshot && snapshot.length >= 3) {
      _runDiff(last.text, snapshot);
    } else {
      console.log('[Dictionary] no usable field reading — nothing to diff (see the field-read warning above for why)');
    }
  });
}

function trackPaste(text, hwnd) {
  state.lastDictationPaste = {
    text,
    hwnd: hwnd || null,
    time: Date.now(),
  };
  _lastFieldSnapshot = '';
  console.log(`[Dictionary] Tracking paste for corrections: "${text.slice(0, 60)}..." hwnd=${hwnd}`);
  _startPolling();
}


function _onKeyActivity() {
  if (!state.lastDictationPaste) return;
  if (_typingTimer) clearTimeout(_typingTimer);
  _typingTimer = setTimeout(async () => {
    _typingTimer = null;
    if (!state.lastDictationPaste) return;
    try {
      const text = await _readFieldText();
      if (text && text.length >= 3) _lastFieldSnapshot = text;
    } catch {}
  }, TYPING_DEBOUNCE_MS);
}



function _startPolling() {
  _stopPolling();
  _pollTimer = setInterval(async () => {
    if (!state.lastDictationPaste || (Date.now() - state.lastDictationPaste.time > CORRECTION_TTL_MS)) {
      _stopPolling();
      state.lastDictationPaste = null;
      return;
    }
    try {
      const text = await _readFieldText();
      if (text && text.length >= 3) {
        _lastFieldSnapshot = text;
      }
    } catch {}
  }, POLL_INTERVAL_MS);
}

function _stopPolling() {
  if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
  if (_typingTimer) { clearTimeout(_typingTimer); _typingTimer = null; }
}


let _lastReadOutcome = null;

function _noteReadOutcome(kind, detail) {
  const key = `${kind}:${kind === 'error' ? String(detail).slice(0, 60) : detail || ''}`;
  if (key === _lastReadOutcome) return;
  _lastReadOutcome = key;

  if (kind === 'ok') {
    console.log(`[Dictionary] field reads are working (${detail || 'focused element'})`);
    return;
  }
  if (kind === 'error') {
    const msg = String(detail || '');
    const denied = /-1743|not allowed|not authori[sz]ed|assistive/i.test(msg);
    console.warn(
      denied
        ? '[Dictionary] macOS is refusing accessibility reads (Automation/System Events not granted) — '
          + 'auto-learned dictionary words CANNOT work until QuickMind is enabled under '
          + 'System Settings → Privacy & Security → Accessibility and → Automation. '
          + `(${msg.trim().slice(0, 160)})`
        : `[Dictionary] macOS field read failed: ${msg.trim().slice(0, 160)}`
    );
    return;
  }
  if (kind === 'nofocus') {
    console.warn(`[Dictionary] ${detail || 'the front app'} reports no focused element — cannot read the field, so nothing can be auto-learned here`);
    return;
  }
  console.warn(
    `[Dictionary] read ${detail || 'the front app'}'s focused element and it returned no text — `
    + 'the app is not publishing its field contents over accessibility, so corrections in it cannot be learned'
  );
}

async function _readFieldText() {
  if (process.platform === 'win32') {
    const helper = await require('./uiaHelper').run('field-value', [], { timeout: 2000, maxBuffer: 64 * 1024 });
    if (helper !== null) return helper;
    return '';
  }

  if (process.platform === 'darwin') {
    const { execFile } = require('child_process');
    const script = `tell application "System Events"
  set frontApp to first application process whose frontmost is true
  set appName to name of frontApp
  try
    set value of attribute "AXManualAccessibility" of frontApp to true
  end try
  set fe to missing value
  try
    set fe to value of attribute "AXFocusedUIElement" of frontApp
  end try
  if fe is missing value then
    try
      set fw to value of attribute "AXFocusedWindow" of frontApp
      set fe to value of attribute "AXFocusedUIElement" of fw
    end try
  end if
  if fe is missing value then return "none|" & appName
  repeat with attrRef in {"AXValue", "AXSelectedText", "AXTitle", "AXDescription"}
    set attrName to attrRef as text
    try
      set v to value of attribute attrName of fe
      if v is not missing value then
        set t to v as text
        if (count of t) > 0 then return "ok|" & t
      end if
    end try
  end repeat
  return "empty|" & appName
end tell`;
    return new Promise(resolve => {
      execFile('osascript', ['-e', script], { timeout: 3000 }, (err, stdout, stderr) => {
        if (err) {
          _noteReadOutcome('error', String(stderr || err.message || ''));
          return resolve('');
        }
        const out = String(stdout || '').trim();
        const bar = out.indexOf('|');
        const tag = bar < 0 ? '' : out.slice(0, bar);
        const rest = bar < 0 ? '' : out.slice(bar + 1);
        if (tag === 'ok')    { _noteReadOutcome('ok', rest.length + ' chars'); return resolve(rest); }
        if (tag === 'empty') { _noteReadOutcome('empty', rest); return resolve(''); }
        if (tag === 'none')  { _noteReadOutcome('nofocus', rest); return resolve(''); }
        _noteReadOutcome('error', `unrecognised reply "${out.slice(0, 60)}"`);
        return resolve(out);
      });
    });
  }

  return '';
}


let _commonWords = null;

function _loadCommonWords() {
  if (_commonWords) return _commonWords;
  _commonWords = new Set();
  try {
    const fs   = require('fs');
    const path = require('path');
    const zlib = require('zlib');
    const file = path.join(__dirname, '..', 'assets', 'dictionary', 'common-words.txt.gz');
    const text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
    for (const line of text.split('\n')) {
      const w = line.trim();
      if (w) _commonWords.add(w);
    }
    console.log(`[Dictionary] Loaded ${_commonWords.size} common words for the auto-learn guard`);
  } catch (e) {
    console.warn('[Dictionary] Common-word list unavailable — auto-learn guard disabled:', e.message);
  }
  return _commonWords;
}

function _isCommonWord(word) {
  if (!word) return false;
  const set = _loadCommonWords();
  if (!set.size) return false;
  return set.has(word.toLowerCase());
}

let _frequentWords = null;

function _loadFrequentWords() {
  if (_frequentWords) return _frequentWords;
  _frequentWords = new Set();
  try {
    const fs   = require('fs');
    const path = require('path');
    const zlib = require('zlib');
    const file = path.join(__dirname, '..', 'assets', 'dictionary', 'frequent-words.txt.gz');
    const text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
    for (const line of text.split('\n')) {
      const w = line.trim();
      if (w) _frequentWords.add(w);
    }
  } catch (e) {
    console.warn('[Dictionary] Frequent-word list unavailable — substitution guard disabled:', e.message);
  }
  return _frequentWords;
}

function _isFrequentWord(word) {
  if (!word) return true;
  const set = _loadFrequentWords();
  if (!set.size) return true;
  return set.has(word.toLowerCase());
}


function _editDist(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => i === 0 ? j : j === 0 ? i : 0)
  );
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
  return dp[m][n];
}

async function _runDiff(originalText, fieldText) {
  console.log(`[Dictionary] Diffing — original: "${originalText.slice(0, 80)}..."`);
  console.log(`[Dictionary] Diffing — field:    "${fieldText.slice(0, 80)}..."`);

  const originalWords = splitWords(originalText);
  const allFieldWords = splitWords(fieldText);
  const origLower = originalWords.map(w => w.toLowerCase());

  let compareWords = allFieldWords;
  let endsAtCaret = true;
  if (allFieldWords.length > originalWords.length + 3) {
    const winLen = originalWords.length;
    let bestScore = -1, bestStart = 0;
    for (let start = 0; start <= allFieldWords.length - winLen; start++) {
      const winLower = allFieldWords.slice(start, start + winLen).map(w => w.toLowerCase());
      const score = origLower.filter(w => winLower.includes(w)).length;
      if (score > bestScore) { bestScore = score; bestStart = start; }
    }
    if (bestScore >= Math.ceil(origLower.length * 0.35)) {
      compareWords = allFieldWords.slice(bestStart, bestStart + winLen);
      endsAtCaret = bestStart + winLen >= allFieldWords.length;
    }
  }

  let compareLower = compareWords.map(w => w.toLowerCase());

  const matchCount = origLower.filter(w => compareLower.includes(w)).length;
  const similarity = matchCount / Math.max(origLower.length, 1);
  if (similarity < 0.5) {
    const span = originalWords.length <= SHORT_DICTATION_WORDS
      ? closestSpan(originalWords, allFieldWords) : null;
    if (!span) {
      console.log(`[Dictionary] Text too different (${(similarity * 100).toFixed(0)}%) — skipping`);
      return;
    }
    compareWords = allFieldWords.slice(span.start, span.start + span.len);
    compareLower = compareWords.map(w => w.toLowerCase());
    endsAtCaret = span.start + span.len >= allFieldWords.length;
    console.log(`[Dictionary] Short dictation found by its letters: "${originalWords.join(' ')}" → "${compareWords.join(' ')}" (${span.dist} letter(s) apart)`);
  }

  const n = origLower.length, m = compareLower.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++)
      dp[i][j] = origLower[i - 1] === compareLower[j - 1]
        ? dp[i - 1][j - 1] + 1
        : Math.max(dp[i - 1][j], dp[i][j - 1]);

  let i = n, j = m;
  const origMatched = new Set(), currMatched = new Set();
  const aligned = [];
  while (i > 0 && j > 0) {
    if (origLower[i - 1] === compareLower[j - 1]) {
      origMatched.add(i - 1); currMatched.add(j - 1);
      aligned.push([i - 1, j - 1]);
      i--; j--;
    } else if (dp[i - 1][j] > dp[i][j - 1]) { i--; }
    else { j--; }
  }

  const origUnmatched = [];
  for (let x = 0; x < n; x++) if (!origMatched.has(x)) origUnmatched.push(x);
  const currUnmatched = [];
  for (let x = 0; x < m; x++) if (!currMatched.has(x)) currUnmatched.push(x);

  const corrections = [];
  for (const fix of caseFixes({ originalWords, fieldWords: compareWords, aligned })) {
    const corrWord = compareWords[fix.j];
    if (corrWord.length <= 2 || !isSpeakableTerm(corrWord)) continue;
    if (_isCommonWord(corrWord)) {
      console.log(`[Dictionary] Skipping "${corrWord}" — common English word, not a unique term`);
      continue;
    }
    corrections.push({ original: originalWords[fix.i], corrected: corrWord });
  }

  if ((origUnmatched.length === 0 || currUnmatched.length === 0) && corrections.length === 0) {
    console.log('[Dictionary] No word substitutions found');
    return;
  }
  if (origUnmatched.length && currUnmatched.length) {
    console.log(`[Dictionary] Unmatched — original: [${origUnmatched.map(x => originalWords[x])}], field: [${currUnmatched.map(x => compareWords[x])}]`);
  }

  const partial = endsAtCaret
    ? midEditPair({ originalWords, origUnmatched, fieldWords: compareWords, currUnmatched })
    : null;
  if (partial) {
    console.log(`[Dictionary] Reading was captured mid-word ("${partial.typed}" is a partial "${partial.target}") — not learning from it`);
    return;
  }

  const usedOrig = new Set();
  const usedCurr = new Set();
  for (const run of mergedRuns({ originalWords, origUnmatched, fieldWords: compareWords, currUnmatched })) {
    const heard = run.orig.map((x) => originalWords[x]);
    const corrWord = compareWords[run.cj];
    run.orig.forEach((x) => usedOrig.add(x));
    usedCurr.add(run.cj);
    if (!isSpeakableTerm(corrWord) || !heard.every(isSpeakableTerm)) {
      console.log(`[Dictionary] Skipping "${corrWord}" (was: "${heard.join(' ')}") — not a speakable term`);
      continue;
    }
    if (_isCommonWord(corrWord)) {
      console.log(`[Dictionary] Skipping "${corrWord}" — common English word, not a unique term`);
      continue;
    }
    corrections.push({ original: heard.join(' '), corrected: corrWord });
  }

  for (const oi of origUnmatched) {
    if (usedOrig.has(oi)) continue;
    const origWord = originalWords[oi];
    if (origWord.length <= 2) continue;
    let bestJ = -1, bestDist = Infinity;
    for (const cj of currUnmatched) {
      if (usedCurr.has(cj)) continue;
      const dist = Math.abs(oi / n - cj / m);
      if (dist < bestDist) { bestDist = dist; bestJ = cj; }
    }
    if (bestJ >= 0 && bestDist < 0.35) {
      const corrWord = compareWords[bestJ];
      if (corrWord.length <= 2) continue;
      if (!isSpeakableTerm(corrWord) || !isSpeakableTerm(origWord)) {
        console.log(`[Dictionary] Skipping "${corrWord}" (was: "${origWord}") — not a speakable term`);
        continue;
      }
      if (origWord.toLowerCase() === corrWord.toLowerCase()) continue;
      const maxDist = Math.ceil(Math.max(origWord.length, corrWord.length) * 0.6);
      const dist = _editDist(origWord.toLowerCase(), corrWord.toLowerCase());
      if (dist > maxDist) {
        console.log(`[Dictionary] Skipping "${corrWord}" (was: "${origWord}") — edit dist ${dist} > ${maxDist}`);
        continue;
      }
      if (_isCommonWord(corrWord)) {
        console.log(`[Dictionary] Skipping "${corrWord}" — common English word, not a unique term`);
        continue;
      }
      usedCurr.add(bestJ);
      corrections.push({ original: origWord, corrected: corrWord });
    }
  }

  if (corrections.length === 0) {
    console.log('[Dictionary] No valid corrections after filtering');
    return;
  }

  console.log(`[Dictionary] Found ${corrections.length} correction(s):`, JSON.stringify(corrections));

  for (const c of corrections) {
    if (_suppressedWords.has(c.corrected.toLowerCase())) {
      console.log(`[Dictionary] "${c.corrected}" is suppressed (user undid it) — skipping`);
      continue;
    }
    const fromLower = c.original.toLowerCase();
    const subFrom = (fromLower !== c.corrected.toLowerCase() && !_isFrequentWord(fromLower))
      ? fromLower : null;

    const words = _store.get('dictionary', []);
    const existing = words.find(w => w.word.toLowerCase() === c.corrected.toLowerCase());
    if (existing) {
      if (subFrom && existing.from !== subFrom) {
        _suggest({ word: existing.word, was: c.original, id: existing.id, kind: 'substitution', from: subFrom });
      } else {
        console.log(`[Dictionary] "${c.corrected}" already in dictionary`);
      }
      continue;
    }

    _suggest({ word: c.corrected, was: c.original, kind: 'add', from: subFrom });
  }
}


module.exports = { init, trackPaste };
