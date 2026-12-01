/* ══ TEXT-TO-SPEECH — read AI responses aloud (Deepgram Aura via the server) ══
   - speak(text, btn): one-shot (the per-response speaker button).
   - ttsStreamReset/Feed/Flush: streaming mode for AI Voice mode — speaks each
     sentence as it's generated so the voice keeps pace with the answer. */

let _audio = null;        // current HTMLAudioElement
let _activeBtn = null;    // button currently loading/playing (one-shot mode)
let _gen = 0;             // bumped on any stop/reset to invalidate in-flight work
const _cache = new Map(); // text → object URL (audio blob)

const ICON_SPEAK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
const ICON_STOP  = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>';
const ICON_SPIN  = '<span class="tts-spin"></span>';

export function isSpeaking() { return !!_audio && !_audio.paused; }

function _setBtn(btn, state, errMsg) {
  if (!btn) return;
  btn.classList.toggle('tts-playing', state === 'playing');
  btn.classList.toggle('tts-loading', state === 'loading');
  btn.classList.toggle('tts-error', state === 'error');
  btn.innerHTML = state === 'playing' ? ICON_STOP : state === 'loading' ? ICON_SPIN : ICON_SPEAK;
  btn.title = state === 'playing' ? 'Stop'
    : state === 'loading' ? 'Loading…'
    : state === 'error' ? ('Read-aloud failed' + (errMsg ? `: ${errMsg}` : ''))
    : 'Read aloud';
}

function _flashError(btn, msg) {
  if (!btn) return;
  _setBtn(btn, 'error', msg);
  setTimeout(() => { if (!btn.classList.contains('tts-playing') && !btn.classList.contains('tts-loading')) _setBtn(btn, 'idle'); }, 3000);
}

let _curResolve = null; // resolves the in-flight streaming-queue playback on stop

export function stopSpeaking() {
  _gen++;
  _queue = [];
  _queueRunning = false;
  if (_audio) { try { _audio.pause(); } catch {} _audio = null; }
  if (_curResolve) { const r = _curResolve; _curResolve = null; r(); }
  if (_activeBtn) { _setBtn(_activeBtn, 'idle'); _activeBtn = null; }
}

async function _fetchAudioUrl(text) {
  if (_cache.has(text)) { console.log('[tts] cache hit'); return _cache.get(text); }
  const res = await Promise.race([
    window.stripAPI.synthesizeSpeech(text),
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout (30s)')), 30000)),
  ]);
  if (!res || res.error || !res.audioBase64) throw new Error(res?.error || 'tts_failed');
  const bin = atob(res.audioBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: res.mime || 'audio/wav' }));
  _cache.set(text, url);
  return url;
}

// Strip markdown / code so the voice reads clean prose, not "asterisk asterisk".
function _forTts(s) {
  return (s || '')
    // A draft's markers (ADR 0039) are not words: "[DRAFT]" was read as "draft".
    .replace(/\\?\[\\?\/?DRAFT\\?\]/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_#>`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ── One-shot (speaker button) ────────────────────────────────────────────── */
export async function speak(text, btn = null) {
  const clean = _forTts(text);
  if (!clean) return;
  console.log(`[tts] speak() len=${clean.length} hasBtn=${!!btn}`);
  if (_activeBtn === btn && btn && _audio) { console.log('[tts] toggle stop'); stopSpeaking(); return; }
  stopSpeaking();
  const myGen = _gen;
  _activeBtn = btn;
  _setBtn(btn, 'loading');

  let url;
  try { url = await _fetchAudioUrl(clean); }
  catch (e) { console.warn('[tts] synth FAILED:', e.message); if (myGen === _gen && _activeBtn === btn) { _flashError(btn, e.message); _activeBtn = null; } return; }
  if (myGen !== _gen) return;

  const audio = new Audio(url);
  _audio = audio;
  const reset = () => { if (_audio === audio) _audio = null; if (_activeBtn === btn) { _setBtn(btn, 'idle'); _activeBtn = null; } };
  audio.onended = () => { console.log('[tts] ended'); reset(); };
  audio.onerror = () => { console.warn('[tts] playback error'); if (_audio === audio) _audio = null; if (_activeBtn === btn) { _flashError(btn, 'playback error'); _activeBtn = null; } };
  try { await audio.play(); console.log('[tts] playing'); _setBtn(btn, 'playing'); }
  catch (e) { console.warn('[tts] play() blocked:', e?.message); if (_audio === audio) _audio = null; if (_activeBtn === btn) { _flashError(btn, 'playback blocked'); _activeBtn = null; } }
}

export function makeSpeakBtn(getTextFn) {
  const btn = document.createElement('button');
  btn.className = 'conv-action-btn tts-btn';
  _setBtn(btn, 'idle');
  btn.addEventListener('click', (e) => { e.stopPropagation(); speak(getTextFn(), btn); });
  return btn;
}

/* ── Streaming (AI Voice mode) ─────────────────────────────────────────────── */
let _queue = [];           // pending {text}
let _queueRunning = false;
let _consumed = 0;         // chars of the accumulated text already enqueued

export function ttsStreamReset() {
  stopSpeaking();          // bumps _gen, clears queue/audio
  _consumed = 0;
}

// Feed the full accumulated (marker-stripped) answer text. Enqueue any NEW
// complete sentences past what we've already spoken.
export function ttsStreamFeed(fullText) {
  const t = fullText || '';
  if (t.length <= _consumed) return;
  const pending = t.slice(_consumed);
  const re = /[.!?](?=\s|$)|\n+/g;   // sentence end: . ! ? before space/EOL, or newline
  let m, lastEnd = 0;
  while ((m = re.exec(pending)) !== null) {
    const end = m.index + m[0].length;
    const sentence = _forTts(pending.slice(lastEnd, end));
    if (sentence.length >= 2) _enqueue(sentence);
    lastEnd = end;
  }
  _consumed += lastEnd;
}

// At finalize, speak whatever's left (the last sentence with no terminal punctuation).
export function ttsStreamFlush(fullText) {
  ttsStreamFeed(fullText);
  const rem = _forTts((fullText || '').slice(_consumed));
  if (rem.length >= 2) _enqueue(rem);
  _consumed = (fullText || '').length;
}

function _enqueue(text) { _queue.push(text); _pump(); }

async function _pump() {
  if (_queueRunning) return;
  _queueRunning = true;
  const myGen = _gen;
  while (_queue.length && myGen === _gen) {
    const text = _queue.shift();
    await _playBlocking(text, myGen);
  }
  if (myGen === _gen) _queueRunning = false;
}

// Synthesize + play one sentence; resolve when it ENDS so the next plays in order.
function _playBlocking(text, gen) {
  return new Promise(async (resolve) => {
    _curResolve = resolve;
    const finish = () => { if (_curResolve === resolve) _curResolve = null; resolve(); };
    if (gen !== _gen) { finish(); return; }
    let url;
    try { url = await _fetchAudioUrl(text); }
    catch (e) { console.warn('[tts] stream chunk failed:', e.message); finish(); return; }
    if (gen !== _gen) { finish(); return; }
    const audio = new Audio(url);
    _audio = audio;
    audio.onended = finish;
    audio.onerror = finish;
    try { await audio.play(); }
    catch (e) { console.warn('[tts] stream play blocked:', e?.message); finish(); }
  });
}
