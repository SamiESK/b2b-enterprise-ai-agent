'use strict';

/**
 * dictionaryCorrection.js — Auto-learns dictionary words from user corrections.
 *
 * Flow:
 * 1. After dictation paste, `trackPaste(text, hwnd)` stores the original text.
 * 2. A background poller reads the focused field every 3s via accessibility APIs.
 * 3. When Enter is pressed (or after 2 min), diff the last snapshot against
 *    the original paste. Word substitutions are auto-added to the dictionary.
 *
 * Works on Windows (UIAutomation) and macOS (AppleScript).
 */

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
const TYPING_DEBOUNCE_MS = 300; // read the field this long after the last keystroke
const MID_EDIT_RETRY_MS  = 250; // wait before re-reading a field caught mid-keystroke

// One-line description of a field reading for the log: length plus the tail,
// which is where a half-typed word shows up.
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
const _suppressedWords = new Set(); // words the user explicitly undid — never auto-learn these again

// ── Announcing what was learned ──────────────────────────────────────────────
//
// THROUGH MAIN'S `notify()`, like every other notification in the app.
//
// This used to go main → IPC (`dictionary-auto-added`) → the strip renderer →
// `showDictUndoToast` → the renderer's own notifier. That made the one
// notification the user is most likely to act on the ONLY one that depended on
// a renderer-side driver being up, and when that driver was not up the item was
// dropped in the renderer console — invisible in the terminal, which showed the
// notification being sent and nothing else. `notify()` places the shade itself
// (it knows the tier and whether the strip is open), logs `[notify] sent …`
// either way, and routes the Undo back through `pill-notify-action`.
//
// The Undo also stops needing a renderer: all three operations it can perform
// are main's already.
function _suggest({ word, was, kind, id, from }) {
  const isRule = kind === 'substitution';
  const quoted = `“${word}”`;
  try {
    require('../ipc/pill').notify({
      tier: 'actionable',
      // A QUESTION, NOT A REPORT. This card used to read "Added X to your
      // dictionary" with an Undo — the dictionary had already changed and you
      // were told afterwards. A tester who dictated an ordinary sentence and
      // touched nothing was informed that "enabled.Screenshot" had been added,
      // and the fair objection was never that the word was wrong: it was that
      // nothing should change the dictionary without being asked.
      //
      // Nothing is written until the button is pressed. Ignore the card and the
      // dictionary is exactly as you left it, which is what makes a wrong guess
      // cost nothing at all.
      title: (isRule ? 'Spell that as ' : 'Add ') + quoted + (isRule ? '?' : ' to your dictionary?'),
      em: quoted,
      ...(was ? { sub: `heard as “${was}”` } : {}),
      // Longer than the old 7s: this asks for a decision rather than offering a
      // reversal, and an unanswered question expires having done nothing.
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

/** Write the word. Only ever reached from a suggestion the user pressed Add on. */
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
      // Still flagged: it came from a correction rather than from the Dictionary
      // screen, and the UI distinguishes the two.
      autoLearned: true,
      ...(subFrom ? { from: subFrom } : {}),
    };
    _store.set('dictionary', [entry, ...words]);
    // The word is wanted again. Clear by WORD now — the id the server will hand
    // back is not known yet, and it may well be the id of the very row the user
    // deleted, which is the case that used to bury this permanently.
    _noteAdded({ word });
    console.log(`[Dictionary] Added on request: "${word}" (heard as: "${was}")${subFrom ? ` [substitution: "${subFrom}" → "${word}"]` : ''}`);

    // Sync to server — preserve the local-only `from` field across the replace
    if (_addDictionaryWord) {
      try {
        const serverEntry = await _addDictionaryWord(word, subFrom || undefined);
        if (serverEntry) {
          // And by id — `reconcile` matches tombstones on the id, and a
          // case-insensitive server dedupe returns the row it never deleted.
          _noteAdded({ id: serverEntry.id, word });
          const updated = _store.get('dictionary', []);
          _store.set('dictionary', updated.map((w) => (w.id === entry.id
            ? { ...serverEntry, autoLearned: true, ...(subFrom ? { from: subFrom } : {}) }
            : w)));
        }
      } catch { /* the local entry stands; the next sync carries it */ }
    }
    _announceDictionaryChanged();
  } catch (e) {
    console.log('[Dictionary] add failed:', e && e.message);
  }
}

/** Teach an EXISTING entry a new spelling source. Accepted suggestions only. */
function _commitSubstitution({ id, from, word }) {
  try {
    const words = _store.get('dictionary', []);
    const hit = words.find((w) => w.id === id);
    if (!hit || !from || hit.from === from) return;
    hit.from = from;
    _store.set('dictionary', words);
    console.log(`[Dictionary] Substitution added on request: "${from}" → "${hit.word || word}"`);
    // The account keeps the rule too (dictionary.sounds_like), so it follows
    // the user to other computers. The add route dedupes and only sets it.
    if (_addDictionaryWord && hit.id && !String(hit.id).startsWith('local_')) {
      Promise.resolve(_addDictionaryWord(hit.word || word, from)).catch(() => { /* next sync pushes it */ });
    }
    _announceDictionaryChanged();
  } catch (e) {
    console.log('[Dictionary] substitution failed:', e && e.message);
  }
}

// The old `_undoAutoAdd` lived here. It removed a word the app had added on
// its own and suppressed it for the session — machinery that only made sense
// while corrections were written first and questioned afterwards. Nothing is
// written unasked now, so there is nothing to take back. `_suppressedWords`
// stays, fed by the explicit `dictionary:suppress` IPC from the Dictionary
// screen, which is a user saying "stop offering me this".

/** Undo a RULE: only the spelling rule comes off. The word was already there
 *  and the user never added it, so deleting the entry would be wrong. */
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

/**
 * Tell the dictionary store that this word is wanted again, so a pending
 * deletion of it cannot bury it on the next sync. See `noteAdded` in
 * ipc/dictionary.js for what that costs when it is skipped.
 */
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
  } catch { /* the store is already correct */ }
}

// ── Public API ───────────────────────────────────────────────────────────────

function init({ store, addDictionaryWord }) {
  _store = store;
  _addDictionaryWord = addDictionaryWord;

  // Capture the field shortly after the user stops typing. This keeps the
  // snapshot fresh with their FINAL corrected text — captured during the natural
  // pause before they press Enter — instead of relying on the slow 3s poll,
  // which can be stale by a few characters (the bug where "Eskirjeh" got learned
  // as "Eskirje" because the last poll fired before the final letter was typed).
  try {
    const { uIOhook } = require('uiohook-napi');
    uIOhook.on('keydown', _onKeyActivity);
  } catch (e) {
    console.warn('[Dictionary] keystroke hook unavailable:', e.message);
  }

  // When the user clicks Undo on the dictionary toast, suppress that word
  // for the rest of the session so it doesn't get auto-learned again.
  ipcMain.handle('dictionary:suppress', (_, { word }) => {
    if (word) {
      _suppressedWords.add(word.toLowerCase());
      console.log(`[Dictionary] Suppressed: "${word}"`);
    }
    return { success: true };
  });

  // Undo for a SUBSTITUTION backfill. Deleting the entry would be wrong here —
  // the word was already in the dictionary and the user did not add it; all that
  // was learned is a spelling rule, so only the rule comes off.
  ipcMain.handle('dictionary:clear-substitution', (_, { id }) => _clearSubstitution(id));

  // Enter pressed → diff the cached snapshot (or read field immediately) against original
  ipcMain.on('_dict-enter-pressed', async () => {
    if (!state.lastDictationPaste) return;
    _stopPolling();
    const last = state.lastDictationPaste;
    state.lastDictationPaste = null;

    const cached = _lastFieldSnapshot;
    _lastFieldSnapshot = '';
    if (_typingTimer) { clearTimeout(_typingTimer); _typingTimer = null; }

    // The keydown fires before the OS processes Enter, so a live read MIGHT still
    // catch the field — but in send-on-Enter apps (Slack, etc.) the field clears
    // before the async UIA read resolves, returning empty. So don't trust either
    // source blindly: read live, then pick whichever of (live, cached) best
    // matches the original pasted text. The typing-debounced cache is usually the
    // freshest complete copy; an empty/cleared live read scores out.
    let live = '';
    try { live = await _readFieldText(); } catch {}
    let snapshot = pickBestFieldText([live, cached], last.text);

    // Say which reading won and what the alternatives were. Without this the
    // log shows one field string and no way to tell whether the live read came
    // back empty, came back stale, or was never the problem — which is exactly
    // the ambiguity that made the half-typed-word bug take a round to place.
    console.log(`[Dictionary] field readings — live: ${_desc(live)}, cached: ${_desc(cached)} → using ${_desc(snapshot)}`);

    // A reading whose caret word is a half-typed prefix of a word we are about
    // to diff is a frame from the middle of the user's edit, not their final
    // text. Read once more: where Enter does not submit, the field has settled
    // by now; where it does, the field is empty and the retry scores out, so it
    // costs one osascript round trip and never makes things worse.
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
      // Never fall silent here. "Enter detected — checking for corrections"
      // followed by nothing at all was the entire symptom of the Chromium
      // accessibility problem, and it read as "there was nothing to correct".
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
  // Start polling the field content in the background
  _startPolling();
}

// ── Typing-aware capture ─────────────────────────────────────────────────────

// Fired on every global keystroke. Only does work while a dictation paste is
// being tracked: ~300ms after the user stops typing, read the field so the
// snapshot reflects their final corrected text (before they press Enter).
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

// Choosing between field readings, and spotting a half-typed one, live in
// lib/fieldSnapshot.js — they are pure string work and the only part of this
// file that can be unit-tested without a focused window and an OS to read it.

// ── Field polling ────────────────────────────────────────────────────────────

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

// ── Field reading (accessibility APIs — no clipboard) ────────────────────────

// ── macOS accessibility reachability ─────────────────────────────────────────
//
// Everything downstream of `_readFieldText` on macOS depends on things the app
// can neither grant nor detect up front: the Automation → System Events TCC
// grant, and the target app actually publishing an accessibility tree. When any
// of it is missing every read comes back empty and the whole auto-learn feature
// is inert — which in the log looked exactly like "you never corrected
// anything".
//
// The previous version of this could not report that, for a reason worth
// keeping written down: it treated "osascript exited 0" as success and set a
// latch, so ONE read that succeeded while returning an empty string marked
// accessibility permanently healthy and silenced every real failure after it.
// A field log could therefore show "Enter detected" with nothing after it,
// forever, with no warning anywhere. Outcomes are now reported on CHANGE — one
// line each time the answer differs from the last one, never a permanent latch.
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
  // kind === 'empty'
  console.warn(
    `[Dictionary] read ${detail || 'the front app'}'s focused element and it returned no text — `
    + 'the app is not publishing its field contents over accessibility, so corrections in it cannot be learned'
  );
}

async function _readFieldText() {
  if (process.platform === 'win32') {
    // Signed native helper only (no powershell.exe → not flagged by EDR).
    const helper = await require('./uiaHelper').run('field-value', [], { timeout: 2000, maxBuffer: 64 * 1024 });
    if (helper !== null) return helper;
    // No PowerShell fallback — helper-only (EDR safety).
    return '';
  }

  if (process.platform === 'darwin') {
    // ── READ THE FOCUSED ELEMENT, NOT "a text area of the front window" ──────
    //
    // This asked for `first text area of (first window of <frontmost process>)
    // whose focused is true`, which finds an element only when the editable is
    // a DIRECT AXTextArea child of the app's front window. That is true of
    // native Cocoa apps and false of every place this feature is actually used:
    // in Safari, Chrome and Electron apps the editable lives inside an
    // AXWebArea, several levels down, and is not a `text area of window` at
    // all. So the read returned empty, `_pickBestFieldText` discarded it,
    // `_runDiff` never ran, and no correction was ever learned on macOS.
    //
    // The field log shows exactly that shape — "Enter detected — checking for
    // corrections" with nothing after it, because the diff was never reached.
    //
    // AXFocusedUIElement is the accessibility API's own answer to "what has
    // focus", wherever it lives in the tree, so it works for a native text
    // area, a browser text box and an Electron composer alike. AXValue first;
    // some web controls expose their text as AXSelectedText/AXTitle instead of
    // AXValue, so try the alternates rather than give up.
    //
    // ── AXManualAccessibility: why Chrome read back empty ────────────────────
    //
    // Chromium and Electron do not build an accessibility tree until an
    // assistive client asks for one — it is expensive, so it stays off until
    // something proves it is needed. VoiceOver trips that detection; a plain
    // osascript query does not. So in Chrome, Edge, Slack, VS Code, Discord and
    // every other Chromium-shell app, AXFocusedUIElement resolved to an element
    // whose AXValue was empty, osascript exited 0, and the read returned "" —
    // a silence indistinguishable from an empty field. That is the whole reason
    // auto-learn never fired for anyone dictating into a browser, which is
    // where this feature is used most.
    //
    // Setting AXManualAccessibility on the application element is the
    // documented way for an AT to say "publish your tree". It is per-process
    // and per-launch, so it is set on every read rather than once.
    //
    // It is not free: the target app then maintains an accessibility tree for
    // the rest of its life, which on a heavy page costs Chrome real work. That
    // is the same cost any screen reader imposes, it applies only to whatever
    // app is frontmost while a dictation paste is being tracked, and the
    // alternative is a feature that cannot work in a browser at all.
    //
    // ── The reply is tagged, not bare ────────────────────────────────────────
    //
    // A bare string cannot distinguish "the field is genuinely empty" from
    // "this app publishes nothing" from "there is no focused element", and
    // conflating them is what kept this dead and quiet. The script answers
    // "ok|<text>", "empty|<app>" or "none|<app>" instead.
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
    // execFile, NOT exec: this script is MULTILINE, and putting it through a
    // shell means quoting it, and `JSON.stringify` escapes a newline as the two
    // characters \n — which osascript receives literally and rejects with
    // "syntax error: Expected end of line but found unknown token. (-2741)".
    // That is the error in the field log. execFile passes the script as one
    // argv element with its real newlines intact and no shell in the way.
    //
    // 3s, not 2s: the first read after AXManualAccessibility flips has to wait
    // for Chromium to build a tree it had not built before.
    return new Promise(resolve => {
      execFile('osascript', ['-e', script], { timeout: 3000 }, (err, stdout, stderr) => {
        // A TCC refusal is error -1743 ("not authorised to send Apple events").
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
        // Untagged: an older script shape or unexpected output. Use it if it
        // looks like text, but say that the contract was not honoured.
        _noteReadOutcome('error', `unrecognised reply "${out.slice(0, 60)}"`);
        return resolve(out);
      });
    });
  }

  return '';
}

// ── Common-word guard ────────────────────────────────────────────────────────
//
// Only UNIQUE terms (names, jargon, product names) belong in the auto-learned
// dictionary — never common English words. We bundle a ~370k English word list
// and skip any correction whose target is a real word. So correcting
// "Summarizes" → "Summarize" (both real words) is ignored, while a name
// respelling like "Trey" → "Trye" (not a real word) is still learned.

let _commonWords = null; // Set<string> | null — lazy-loaded, cached for the session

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

// True when `word` is an ordinary English word that shouldn't be auto-learned.
// Fails OPEN (returns false) if the list couldn't load, so learning still works.
function _isCommonWord(word) {
  if (!word) return false;
  const set = _loadCommonWords();
  if (!set.size) return false;
  return set.has(word.toLowerCase());
}

// A small (~10k) list of the MOST frequent English words. Used to gate
// SUBSTITUTION rules (from → to): remapping a very common word like "their"
// would hijack every occurrence in dictation, so we only build a substitution
// when the misheard source word is rare (e.g. "trey"). The comprehensive list
// above can't do this — it contains "trey" too — so we need a frequency list.
let _frequentWords = null; // Set<string> | null — lazy, cached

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

// True when `word` is among the most common English words — too risky to use as
// a substitution source. Fails CLOSED (returns true) when the list is missing,
// so we never create a blanket remap we can't vet.
function _isFrequentWord(word) {
  if (!word) return true;
  const set = _loadFrequentWords();
  if (!set.size) return true;
  return set.has(word.toLowerCase());
}

// ── Diff engine ──────────────────────────────────────────────────────────────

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

  // splitWords is the same tokenizer the reading picker uses. It was written
  // out twice before, and the two copies are required to agree — a word the
  // picker counts as overlap but the diff splits differently is a phantom.
  const originalWords = splitWords(originalText);
  const allFieldWords = splitWords(fieldText);
  const origLower = originalWords.map(w => w.toLowerCase());

  // Slide a window to find the pasted region in the field
  let compareWords = allFieldWords;
  // Whether the compared region runs to the end of the field. A window taken
  // from the MIDDLE of a longer document has a tail that is not the caret, and
  // the half-typed-word test below is only meaningful at the caret.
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

  // Check similarity
  const matchCount = origLower.filter(w => compareLower.includes(w)).length;
  const similarity = matchCount / Math.max(origLower.length, 1);
  if (similarity < 0.5) {
    // A SHORT DICTATION IS FOUND BY ITS LETTERS (2026-11-05). A dictation of a
    // word or two shares no WORDS with its own correction ("Mods" retyped as
    // "MODHS" is 0% the same), so every dictated name fixed by hand was skipped
    // here: the user's MODHS and Gofsco. Look instead for the field's words that
    // spell it most nearly (lib/fieldSnapshot.js closestSpan); a longer
    // dictation that shares under half its words is still not this one.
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

  // LCS to align word sequences
  const n = origLower.length, m = compareLower.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++)
      dp[i][j] = origLower[i - 1] === compareLower[j - 1]
        ? dp[i - 1][j - 1] + 1
        : Math.max(dp[i - 1][j], dp[i][j - 1]);

  // Backtrack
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

  // A CAPITALIZATION FIXED BY HAND ("Gofsco" → "GOFSCO"). The alignment above
  // is in lowercase, so it calls such a word unchanged and it was never offered.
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

  // The reading was taken mid-keystroke: the word at the caret is a strict
  // prefix of a word we're trying to match. Learning from it would teach the
  // dictionary a fragment — "Alai" for "Alaiza" is four characters, inside the
  // 60% edit-distance guard, and not an English word, so it clears every filter
  // below and gets added as if it were deliberate. Two characters ("a") merely
  // fell out as "No valid corrections", which reads like nothing happened.
  // Neither is the truth, so name it.
  const partial = endsAtCaret
    ? midEditPair({ originalWords, origUnmatched, fieldWords: compareWords, currUnmatched })
    : null;
  if (partial) {
    console.log(`[Dictionary] Reading was captured mid-word ("${partial.typed}" is a partial "${partial.target}") — not learning from it`);
    return;
  }

  // A NAME HEARD AS TWO OR THREE WORDS, JOINED BY HAND ("Mod HS" → "MODHS",
  // "Go FSCO" → "GOFSCO"). Paired word by word, one half is too short to pair
  // and the other is offered as all that was heard ("Mod"), so the spelling rule
  // learned only half the sound. The words a run explains are not paired again.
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

  // Pair by position proximity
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
      // NOBODY CAN SAY A DOT. The dictionary maps speech to spelling, so a
      // token that cannot be pronounced as one word is not a correction — it is
      // whatever happened to be on screen. "enabled.Screenshot" got learned this
      // way: stripPunct only removes punctuation at a token's EDGES, so a code
      // identifier survives tokenizing whole, is not a common English word, and
      // sits inside the edit-distance guard against whatever it was paired with.
      // Checked on BOTH sides — a pairing whose source is a code token is
      // garbage even when the candidate looks like a word.
      if (!isSpeakableTerm(corrWord) || !isSpeakableTerm(origWord)) {
        console.log(`[Dictionary] Skipping "${corrWord}" (was: "${origWord}") — not a speakable term`);
        continue;
      }
      if (origWord.toLowerCase() === corrWord.toLowerCase()) continue;
      // Levenshtein guard — max 60% edit distance
      const maxDist = Math.ceil(Math.max(origWord.length, corrWord.length) * 0.6);
      const dist = _editDist(origWord.toLowerCase(), corrWord.toLowerCase());
      if (dist > maxDist) {
        console.log(`[Dictionary] Skipping "${corrWord}" (was: "${origWord}") — edit dist ${dist} > ${maxDist}`);
        continue;
      }
      // Only learn unique terms — never common English words. "Summarizes" →
      // "Summarize" is a real-word edit and shouldn't pollute the dictionary;
      // a non-word respelling like "Trye" still passes through.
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
    // Substitution source: when the misheard word is a respelling (not just a
    // casing fix) of a RARE word, remember it so future dictation deterministically
    // swaps it (e.g. "trey" → "Trye"). Casing was the only enforcement before, which
    // can't change spelling. Skip very common sources to avoid hijacking words.
    const fromLower = c.original.toLowerCase();
    const subFrom = (fromLower !== c.corrected.toLowerCase() && !_isFrequentWord(fromLower))
      ? fromLower : null;

    const words = _store.get('dictionary', []);
    const existing = words.find(w => w.word.toLowerCase() === c.corrected.toLowerCase());
    if (existing) {
      // Backfill the substitution source onto an already-learned word (e.g. a name
      // added before this feature existed) so it finally gets enforced by spelling.
      if (subFrom && existing.from !== subFrom) {
        // ASKED, NOT APPLIED. A spelling rule changes how every future dictation
        // of that sound is written — a larger change than adding a word, and the
        // one a user is least likely to be expecting.
        _suggest({ word: existing.word, was: c.original, id: existing.id, kind: 'substitution', from: subFrom });
      } else {
        console.log(`[Dictionary] "${c.corrected}" already in dictionary`);
      }
      continue;
    }

    // NOTHING IS WRITTEN HERE. The dictionary changes only inside _commitAdd,
    // and _commitAdd runs only when the user presses Add. Everything above this
    // line is a GUESS about what was corrected — and a guess is allowed to be
    // wrong so long as being wrong costs a dismissed card rather than an edit to
    // the user's data.
    _suggest({ word: c.corrected, was: c.original, kind: 'add', from: subFrom });
  }
}


module.exports = { init, trackPaste };
