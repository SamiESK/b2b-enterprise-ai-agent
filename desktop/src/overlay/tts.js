import { featureOff } from '../shared/company-features.js';

let _audio = null;
let _activeBtn = null;
const _cache = new Map();

const ICON_SPEAK = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
const ICON_STOP  = '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>';
const ICON_SPIN  = '<span class="tts-spin"></span>';

export function stopSpeaking() {
  if (_audio) { try { _audio.pause(); } catch {} _audio = null; }
  if (_activeBtn) { _setBtn(_activeBtn, 'idle'); _activeBtn = null; }
}

function _setBtn(btn, state, errMsg) {
  if (!btn) return;
  btn.classList.toggle('tts-playing', state === 'playing');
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
  setTimeout(() => { if (!btn.classList.contains('tts-playing')) _setBtn(btn, 'idle'); }, 3000);
}

async function _fetchAudioUrl(text) {
  if (_cache.has(text)) return _cache.get(text);
  const res = await Promise.race([
    window.electronAPI.synthesizeSpeech(text),
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 30000)),
  ]);
  if (!res || res.error || !res.audioBase64) throw new Error(res?.error || 'tts_failed');
  const bin = atob(res.audioBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: res.mime || 'audio/mpeg' }));
  _cache.set(text, url);
  return url;
}

export async function speak(text, btn = null) {
  if (featureOff('voice')) return;
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return;
  if (_activeBtn === btn && btn && _audio) { stopSpeaking(); return; }
  stopSpeaking();
  _activeBtn = btn;
  _setBtn(btn, 'loading');

  let url;
  try { url = await _fetchAudioUrl(clean); }
  catch (e) { console.warn('[tts] Deepgram synth failed:', e.message); if (_activeBtn === btn) { _flashError(btn, e.message); _activeBtn = null; } return; }
  if (_activeBtn !== btn) return;

  const audio = new Audio(url);
  _audio = audio;
  const reset = () => { if (_audio === audio) _audio = null; if (_activeBtn === btn) { _setBtn(btn, 'idle'); _activeBtn = null; } };
  audio.onended = reset;
  audio.onerror = () => { if (_audio === audio) _audio = null; if (_activeBtn === btn) { _flashError(btn, 'playback error'); _activeBtn = null; } };
  try { await audio.play(); _setBtn(btn, 'playing'); }
  catch { if (_audio === audio) _audio = null; if (_activeBtn === btn) { _flashError(btn, 'playback blocked'); _activeBtn = null; } }
}

export function makeSpeakBtn(getTextFn) {
  const btn = document.createElement('button');
  btn.className = 'chat-msg-speak tts-btn';
  btn.setAttribute('data-qm-feature', 'voice');
  _setBtn(btn, 'idle');
  btn.addEventListener('click', (e) => { e.stopPropagation(); speak(getTextFn(), btn); });
  return btn;
}

export async function isAiVoiceMode() {
  if (featureOff('voice')) return false;
  try { const ss = await window.electronAPI.getStripSettings(); return !!(ss && ss.aiVoiceMode); }
  catch { return false; }
}
