#!/usr/bin/env node
'use strict';


const fs = require('fs');
const os = require('os');
const zlib = require('zlib');
const { Whisper } = require('smart-whisper');
const { clampMs, speechMsIn, hasVoice, mergeTokens, normWord, coveredReach, trimCovered, mostlyCovered, isRecurringFillerWord } = require('./segment-filters');
const _oneWordSeen = new Map();

const WHISPER_SAMPLING_GREEDY = 0;

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2;
const WINDOW_SEC = Math.max(4, Math.min(28, parseInt(process.env.QM_WHISPER_WINDOW_SEC || '', 10) || 6));

const LOCK_DIR = process.env.QM_WHISPER_LOCK || null;
const _lock = require('./transcribeLock').createTranscribeLock(LOCK_DIR, {
  log: (m) => { try { process.stderr.write(`[whisper] ${m}\n`); } catch {} },
});
const acquireTranscribeLock = () => _lock.acquire();
const releaseTranscribeLock = (held) => _lock.release(held);
const OVERLAP_SEC = 1;
const WINDOW_BYTES  = WINDOW_SEC  * SAMPLE_RATE * BYTES_PER_SAMPLE;
const OVERLAP_BYTES = OVERLAP_SEC * SAMPLE_RATE * BYTES_PER_SAMPLE;
const WINDOW_SAMPLES = WINDOW_SEC * SAMPLE_RATE;

const N_THREADS = Math.max(2, Math.min(
  parseInt(process.env.QM_WHISPER_THREADS || '', 10) || 8,
  (os.cpus() || []).length || 4
));

function padToWindow(f32) {
  if (f32.length === WINDOW_SAMPLES) return f32;
  if (f32.length > WINDOW_SAMPLES) return f32.subarray(0, WINDOW_SAMPLES);
  const out = new Float32Array(WINDOW_SAMPLES);
  out.set(f32);
  return out;
}

const VAD_ENABLED = process.env.QM_VAD_OFF !== '1';
const VAD_RMS_THRESHOLD = parseFloat(process.env.QM_VAD_THRESHOLD || '0.016');
const VAD_FRAME = Math.floor(0.02 * SAMPLE_RATE);
const VAD_MIN_SPEECH_FRAMES = parseInt(process.env.QM_VAD_MIN_FRAMES || '', 10) || 25;

function isNonSpeechMarker(t) {
  const s = String(t || '').trim().replace(/^[*\s]+|[*\s]+$/g, '');
  if (!s) return true;
  if (/^[[(][^\])]*[\])]$/.test(s)) return true;
  if (!/[a-z]/i.test(s)) return true;
  return false;
}

const CONTROL_TOKEN_RE = /<\|[^<>|]*\|>/g;
function stripControlTokens(t) {
  return String(t || '').replace(CONTROL_TOKEN_RE, ' ').replace(/\s+/g, ' ').trim();
}

function isRepetitionLoop(text) {
  const s = String(text || '').trim();
  if (s.length < 60) return false;
  try {
    const ratio = s.length / zlib.deflateSync(Buffer.from(s, 'utf8')).length;
    if (ratio > 3.2) return true;
  } catch { }
  const words = s.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);
  if (words.length >= 12 && new Set(words).size / words.length < 0.3) return true;
  return false;
}

const INTERJECTIONS = new Set([
  'huh', 'hah', 'ha', 'bam', 'boom', 'ahh', 'ah', 'ahhh', 'ugh', 'hmm', 'hm',
  'mmm', 'mm', 'oh', 'ooh', 'whoa', 'yo', 'ow', 'ouch', 'psst',
  'shh', 'uh', 'um', 'er', 'eh', 'aha', 'oops', 'phew', 'yay', 'woo', 'yikes',
]);
function isLoneInterjection(text) {
  const norm = String(text || '').toLowerCase().replace(/[^a-z ]+/g, '').replace(/\s+/g, ' ').trim();
  if (!norm) return true;
  if (norm.length > 10) return false;
  return INTERJECTIONS.has(norm);
}

function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function arg(name, def) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : def; }

const speaker   = arg('--speaker', 'Me');
const modelPath = arg('--model');
const language  = arg('--language', 'en');
const useGpu    = process.argv.includes('--gpu');
const fileArg   = arg('--file');
const promptArg = arg('--prompt');
const vadModelArg = arg('--vad');
let vad = null;
if (vadModelArg) { try { vad = require('./vad'); } catch { } }
const SILERO_MIN_SPEECH_MS = parseInt(process.env.QM_SILERO_MIN_MS || '', 10) || 350;
const SILERO_THRESHOLD = parseFloat(process.env.QM_SILERO_THRESHOLD || '0.5');

const DIARIZE = process.argv.includes('--diarize');
const WORD_TIMES = process.argv.includes('--word-times');
const EMB_CACHE = arg('--emb-cache');
const EMB_MIN_SEC = 0.6;
let embedder = null;
if (DIARIZE) { try { embedder = require('./embedder'); } catch (e) { } }

const AUDIO_CTX = Math.min(1500, Math.ceil((WINDOW_SEC + 3) * 50));
const TRANSCRIBE_PARAMS = {
  language,
  n_threads: N_THREADS,
  strategy: WHISPER_SAMPLING_GREEDY,
  best_of: 1,
  beam_size: 1,
  temperature: 0,
  temperature_inc: 0,
  no_context: true,
  audio_ctx: AUDIO_CTX,
  suppress_blank: true,
  suppress_non_speech_tokens: true,
  print_progress: false,
  print_realtime: false,
  print_timestamps: false,
  print_special: false,
  format: 'detail',
  ...(WORD_TIMES ? { token_timestamps: true, split_on_word: true } : {}),
  ...(promptArg ? { initial_prompt: promptArg } : {}),
};

const MIN_CONFIDENCE = parseFloat(process.env.QM_WHISPER_MIN_CONFIDENCE || '0');
const SHORT_MIN_CONFIDENCE = parseFloat(process.env.QM_WHISPER_SHORT_MIN_CONFIDENCE || '0');

if (!modelPath) { emit({ type: 'error', error: 'missing --model <ggml-*.bin>' }); process.exit(2); }

let whisper;
try {
  whisper = new Whisper(modelPath, { gpu: useGpu });
} catch (e) {
  emit({ type: 'error', error: `whisper-load-failed: ${e.message}` });
  process.exit(1);
}

function toFloat32(buf) {
  const n = Math.floor(buf.length / BYTES_PER_SAMPLE);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * BYTES_PER_SAMPLE) / 32768;
  return out;
}

async function speechProfile(f32) {
  if (!VAD_ENABLED) return { speech: true, flags: null, frameSamples: 0 };
  if (vad && vad.ready) {
    try {
      const flags = await vad.speechFrames(f32, SILERO_THRESHOLD);
      if (flags) {
        let n = 0; for (let i = 0; i < flags.length; i++) n += flags[i];
        return { speech: n * vad.FRAME / SAMPLE_RATE * 1000 >= SILERO_MIN_SPEECH_MS, flags, frameSamples: vad.FRAME };
      }
    } catch { }
  }
  const flags = new Uint8Array(Math.floor(f32.length / VAD_FRAME));
  let active = 0;
  for (let i = 0, k = 0; i + VAD_FRAME <= f32.length; i += VAD_FRAME, k++) {
    let sum = 0;
    for (let j = 0; j < VAD_FRAME; j++) { const v = f32[i + j]; sum += v * v; }
    if (Math.sqrt(sum / VAD_FRAME) >= VAD_RMS_THRESHOLD) { flags[k] = 1; active++; }
  }
  return { speech: active >= VAD_MIN_SPEECH_FRAMES, flags, frameSamples: VAD_FRAME };
}

let pending = Buffer.alloc(0);
let cursorSec = 0;
let tailSec = 0;
let lastEmittedText = '';
let prevWindow = null;
let busy = false;
let ready = false;
let stopRequested = false;
let ended = false;
let _loggedShape = false;

function dbg(msg) { try { process.stderr.write(`[whisper:${speaker}] ${msg}\n`); } catch {} }

const MIN_WINDOW_BYTES = Math.max(OVERLAP_BYTES * 2, Math.floor(WINDOW_BYTES / 2));
const CUT_FRAME_BYTES = Math.floor(0.02 * SAMPLE_RATE) * BYTES_PER_SAMPLE;
const CUT_RMS = parseFloat(process.env.QM_CUT_RMS || '0.008');
const CUT_MIN_RUN = 15;
function findSilenceCut(buf, minBytes, maxBytes) {
  const end = Math.min(buf.length, maxBytes);
  let run = 0;
  for (let off = minBytes; off + CUT_FRAME_BYTES <= end; off += CUT_FRAME_BYTES) {
    let sum = 0;
    const n = CUT_FRAME_BYTES / BYTES_PER_SAMPLE;
    for (let i = 0; i < n; i++) { const v = buf.readInt16LE(off + i * BYTES_PER_SAMPLE) / 32768; sum += v * v; }
    if (Math.sqrt(sum / n) < CUT_RMS) {
      if (++run >= CUT_MIN_RUN) return off + CUT_FRAME_BYTES;
    } else run = 0;
  }
  return -1;
}

async function flush(final = false) {
  const isFinal = final || stopRequested;
  if (busy || !ready) return;
  if (pending.length === 0) { if (stopRequested) finishUp(); return; }

  let take;
  let cutAtSilence = false;
  if (isFinal) {
    take = Math.min(pending.length, WINDOW_BYTES);
  } else if (pending.length >= WINDOW_BYTES) {
    const cut = findSilenceCut(pending, MIN_WINDOW_BYTES, WINDOW_BYTES);
    if (cut > 0) { take = cut; cutAtSilence = true; } else take = WINDOW_BYTES;
  } else if (pending.length >= MIN_WINDOW_BYTES) {
    const cut = findSilenceCut(pending, MIN_WINDOW_BYTES, pending.length);
    if (cut <= 0) return;
    take = cut; cutAtSilence = true;
  } else {
    return;
  }
  busy = true;

  const chunk = pending.subarray(0, take);
  const chunkStartSec = cursorSec;
  const coveredSec = tailSec;
  const keepOverlap = !isFinal && !cutAtSilence && take > OVERLAP_BYTES;
  const advanceBytes = keepOverlap ? take - OVERLAP_BYTES : take;
  pending  = pending.subarray(advanceBytes);
  cursorSec += advanceBytes / (SAMPLE_RATE * BYTES_PER_SAMPLE);
  tailSec = keepOverlap ? OVERLAP_SEC : 0;

  const f32 = toFloat32(chunk);
  const chunkMs = f32.length / SAMPLE_RATE * 1000;

  let peak = 0, sumSq = 0;
  for (let i = 0; i < f32.length; i++) { const a = f32[i] < 0 ? -f32[i] : f32[i]; if (a > peak) peak = a; sumSq += f32[i] * f32[i]; }
  const rms = f32.length ? Math.sqrt(sumSq / f32.length) : 0;
  const profile = await speechProfile(f32);
  const speech = profile.speech;
  dbg(`window ${(f32.length / SAMPLE_RATE).toFixed(1)}s peak=${peak.toFixed(3)} rms=${rms.toFixed(4)} speech=${speech}${vad && vad.ready ? ' (silero)' : ''}${isFinal ? ' (final)' : ''}`);

  if (!speech) {
    busy = false;
    if (stopRequested && pending.length === 0) finishUp();
    else flush(isFinal).catch(() => {});
    return;
  }

  try {
    const _held = await acquireTranscribeLock();
    let segments;
    const _tt = Date.now();
    try {
      const { result } = await whisper.transcribe(padToWindow(f32), TRANSCRIBE_PARAMS);
      segments = await result;
    } finally { releaseTranscribeLock(_held); }
    dbg(`transcribe took ${Date.now() - _tt}ms`);
    if (!_loggedShape) {
      _loggedShape = true;
      const kind = Array.isArray(segments) ? `array[${segments.length}]` : typeof segments;
      dbg(`transcribe() returned ${kind}; first=${JSON.stringify((segments || [])[0] ?? null).slice(0, 240)}`);
    }
    const list = Array.isArray(segments) ? segments : (segments ? [segments] : []);
    let emitted = 0;
    let windowLast = null;
    for (const s of list) {
      let text = stripControlTokens((s && (s.text ?? s.speech ?? s.transcript)) || '');
      if (!text || isNonSpeechMarker(text)) { dbg(`drop non-speech marker: "${String(text).slice(0, 24)}"`); continue; }
      if (isRepetitionLoop(text)) { dbg(`drop repetition loop (${text.length} chars): "${text.slice(0, 60)}…"`); continue; }
      if (isLoneInterjection(text)) { dbg(`drop interjection: "${text.slice(0, 24)}"`); continue; }
      const conf = Number(s.confidence ?? s.p ?? 1);
      let fromMs = clampMs(s.from ?? s.start ?? s.t0, chunkMs, 0);
      const toMs = Math.max(fromMs, clampMs(s.to ?? s.end ?? s.t1, chunkMs, fromMs));

      let words = null;
      if (WORD_TIMES && Array.isArray(s.tokens)) {
        words = [];
        let inCtl = false;
        for (const tk of s.tokens) {
          const wt = String((tk && tk.text) || '');
          const w = wt.trim();
          if (inCtl || w.includes('<|')) {
            inCtl = !(w.includes('|>') && w.lastIndexOf('|>') > w.indexOf('<|'));
            continue;
          }
          if (!w || /^\[.*\]$/.test(w)) continue;
          const wf = Number(tk.from), wto = Number(tk.to);
          if (!Number.isFinite(wf) || !Number.isFinite(wto)) continue;
          words.push({ text: wt, fromMs: clampMs(wf, chunkMs), toMs: clampMs(wto, chunkMs) });
        }
        words = words.length ? mergeTokens(words) : null;
      }

      const coveredMs = coveredSec * 1000;
      const reachMs = coveredReach(coveredMs, prevWindow);
      if (coveredMs > 0 && reachMs < coveredMs) dbg(`tail ${coveredSec}s covered only to ${(reachMs / 1000).toFixed(2)}s (previous window ${prevWindow ? 'stopped short' : 'emitted nothing'})`);
      if (coveredMs > 0 && words) {
        const t = trimCovered(words, coveredMs, normWord(lastEmittedText.split(' ').pop()), reachMs);
        if (!t) { dbg(`drop overlap (all ${words.length} words before ${(reachMs / 1000).toFixed(2)}s): "${text.slice(0, 48)}"`); continue; }
        if (t.cut.length) {
          dbg(`trim overlap ${t.cut.length} word(s) "${t.cut.map((w) => w.text).join('').trim().slice(0, 32)}" → "${t.text.slice(0, 48)}"`);
          words = t.words; text = t.text; fromMs = Math.max(fromMs, words[0].fromMs);
        }
      } else if (mostlyCovered(fromMs, toMs, reachMs)) {
        dbg(`drop overlap (mid ${((fromMs + toMs) / 2000).toFixed(2)}s < ${(reachMs / 1000).toFixed(2)}s): "${text.slice(0, 48)}"`); continue;
      }
      if (!text || isNonSpeechMarker(text)) { dbg(`drop non-speech marker after trim: "${String(text).slice(0, 24)}"`); continue; }

      const spanMs = toMs - fromMs;
      const voiced = speechMsIn(profile, fromMs, toMs, SAMPLE_RATE);
      if (!hasVoice(voiced, spanMs, SILERO_MIN_SPEECH_MS)) {
        dbg(`drop no voice under it (${Math.round(voiced)}ms of ${Math.round(spanMs)}ms): "${text.slice(0, 48)}"`); continue;
      }
      const wordCount = text.split(/\s+/).filter(Boolean).length;
      const floor = wordCount <= 2 ? Math.max(MIN_CONFIDENCE, SHORT_MIN_CONFIDENCE) : MIN_CONFIDENCE;
      if (floor > 0 && Number.isFinite(conf) && conf < floor) { dbg(`drop low-conf ${conf.toFixed(2)}<${floor}: "${text.slice(0, 48)}"`); continue; }
      const norm = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (norm && norm === lastEmittedText) { dbg(`drop repeat: "${text.slice(0, 48)}"`); continue; }
      if (isRecurringFillerWord(text, _oneWordSeen)) { dbg(`drop recurring one-word line: "${text.slice(0, 48)}"`); continue; }
      lastEmittedText = norm;

      const start = +(chunkStartSec + fromMs / 1000).toFixed(2);
      const end   = +(chunkStartSec + toMs   / 1000).toFixed(2);

      let embedding = null;
      if (DIARIZE && embedder && embedder.ready) {
        const a = Math.max(0, Math.floor((fromMs / 1000) * SAMPLE_RATE));
        const b = Math.min(f32.length, Math.ceil((toMs / 1000) * SAMPLE_RATE));
        if (b - a >= EMB_MIN_SEC * SAMPLE_RATE) {
          embedding = await embedder.embed(f32.subarray(a, b));
        }
      }

      const wordsOut = words
        ? words.map((w) => ({ text: w.text, start: +(chunkStartSec + w.fromMs / 1000).toFixed(3), end: +(chunkStartSec + w.toMs / 1000).toFixed(3) }))
        : null;
      emit({ type: 'segment', speaker, text, final: true, start, end, confidence: conf, embedding, voicedMs: voiced == null ? null : Math.round(voiced), ...(wordsOut ? { words: wordsOut } : {}) });
      emitted++;
      windowLast = { chunkMs, reachMs: words ? words[words.length - 1].fromMs : toMs };
    }
    prevWindow = windowLast;
    dbg(`transcribed window → ${list.length} raw, ${emitted} emitted`);
  } catch (e) {
    prevWindow = null;
    dbg(`transcribe threw: ${e && e.message}`);
    emit({ type: 'error', error: `transcribe-failed: ${e.message}`, channel: speaker });
  } finally {
    busy = false;
    if (stopRequested && pending.length === 0) finishUp();
    else flush(isFinal).catch(() => {});
  }
}

function finishUp() {
  if (ended) return;
  ended = true;
  emit({ type: 'status', status: 'stopped', speaker });
  try { whisper.free && whisper.free(); } catch {}
  process.exit(0);
}

function stop() {
  if (stopRequested) return;
  stopRequested = true;
  flush(true).catch(() => {});
}

const input = fileArg ? fs.createReadStream(fileArg) : process.stdin;
input.on('data', (buf) => { pending = Buffer.concat([pending, buf]); flush().catch(() => {}); });
input.on('end', stop);
input.on('error', (e) => { emit({ type: 'error', error: `input: ${e.message}` }); stop(); });
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

(async () => {
  const t0 = Date.now();
  try {
    const _held = await acquireTranscribeLock();
    try {
      const { result } = await whisper.transcribe(new Float32Array(WINDOW_SAMPLES), TRANSCRIBE_PARAMS);
      await result;
    } finally { releaseTranscribeLock(_held); }
    dbg(`warmed up in ${Date.now() - t0}ms (n_threads=${N_THREADS} audio_ctx=${AUDIO_CTX} prompt=${promptArg ? `${promptArg.length} chars` : 'off'})`);
  } catch (e) {
    dbg(`warmup failed (continuing): ${e && e.message}`);
  }
  if (DIARIZE && embedder) {
    embedder.initEmbedder({ cacheDir: EMB_CACHE }).then((ok) => {
      dbg(`diarization embedder ${ok ? 'ready' : 'unavailable'}`);
    }).catch(() => {});
  }
  if (vad && vadModelArg) {
    vad.initVad(vadModelArg).then((ok) => {
      emit({ type: 'status', status: ok ? 'silero-ready' : 'silero-unavailable', speaker });
      dbg(`silero vad ${ok ? 'ready' : 'UNAVAILABLE — energy fallback (hallucination risk): ' + (vad.initError && vad.initError.message || '?')}`);
    }).catch(() => {});
  }
  ready = true;
  emit({ type: 'status', status: 'listening', speaker });
  flush().catch(() => {});
})();
