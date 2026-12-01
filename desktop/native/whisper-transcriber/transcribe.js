#!/usr/bin/env node
'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// whisper-transcriber — cross-platform on-device meeting STT (whisper.cpp).
//
// The "Local" engine for Windows (and older macOS / Linux), matching the macOS
// SpeechAnalyzer helper's JSON contract so everything downstream is identical.
//
// Reads raw PCM for ONE channel on stdin and transcribes it on-device. The
// Electron main spawns TWO of these — one per channel — so the transcript is
// speaker-labeled with NO diarization model:
//     whisper-transcriber --speaker Me     < mic PCM
//     whisper-transcriber --speaker others < system-audio PCM
//
// Audio in:  raw 16 kHz, mono, signed 16-bit little-endian PCM on stdin.
//            (The renderer already captures mic + system separately; for Local
//             mode it downmixes/resamples each to this format and pipes it here.)
// Control:   stdin carries PCM, so stop is out-of-band — close stdin (EOF) or
//            send SIGTERM. (The macOS helper self-captures audio, so IT reads a
//            "stop" line; this one can't.)
// Args:      --speaker <label> --model <ggml-*.bin> [--language en] [--gpu]
//
// Output (newline-delimited JSON, identical to the macOS helper):
//   {"type":"status","status":"listening"|"stopped","speaker":"…"}
//   {"type":"segment","speaker":"Me"|"others","text":"…","final":true,"start":..,"end":..}
//   {"type":"error","error":"…"}
//
// ⚠️ Uses `smart-whisper` (a whisper.cpp native addon). In Electron it must be
// built for the runtime's ABI (electron-rebuild) or spawned with a plain Node —
// see README + docs/LOCAL-STT.md (M6 packaging). The transcribe() call shape is
// flagged to verify against the installed version.
// ─────────────────────────────────────────────────────────────────────────────

const fs = require('fs');
const os = require('os');
const zlib = require('zlib');
const { Whisper } = require('smart-whisper');
const { clampMs, speechMsIn, hasVoice, mergeTokens, normWord, coveredReach, trimCovered, mostlyCovered, isRecurringFillerWord } = require('./segment-filters');
const _oneWordSeen = new Map();   // this channel's one-word lines — isRecurringFillerWord

const WHISPER_SAMPLING_GREEDY = 0;   // WhisperSamplingStrategy.WHISPER_SAMPLING_GREEDY

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2;            // s16le
// WINDOW SIZE IS THE TRANSCRIPT LATENCY. A window does not emit until it
// closes, so a speaker mid-sentence waits up to a full window before their
// words appear — at 12 s that read as "15–20 s before anything shows up".
//
// The old 12 s came from a fear that smart-whisper pads every call to whisper's
// fixed 30 s internal window, making small windows waste a full 30 s encode. But
// AUDIO_CTX (below) sizes the encoder to the window — `(WINDOW_SEC+3)*50` frames
// — so a 6 s window encodes ~6 s, not 30 s: SMALLER is both lower-latency AND
// cheaper per call, just more calls (still far inside real-time — a 6 s window
// transcribes in <1 s here). The silence-aligned cut keeps utterances whole, so
// 6 s does not chop sentences the way a blind 6 s hard-cut would.
// Tune via QM_WHISPER_WINDOW_SEC; raise it if a noisy far-end needs more context.
const WINDOW_SEC = Math.max(4, Math.min(28, parseInt(process.env.QM_WHISPER_WINDOW_SEC || '', 10) || 6));

// ── Cross-channel transcribe lock ────────────────────────────────────────────
// TWO helper processes run per meeting (mic + system audio). When both hit
// whisper at the same time the machine pays double: 2× threads of compute AND
// two ~120 MB compute-buffer alloc/free cycles — precisely when the meeting is
// most active, which is when "the whole computer lags". QM_WHISPER_LOCK (set by
// the parent) names a shared mutex dir: only ONE channel transcribes at a time,
// the other waits its turn. Worst-case wait is one transcribe (~3-5 s), well
// inside a window's length, so transcription stays effectively real-time.
// A lock whose release failed (Windows, a directory held open) used to stay
// forever and cost every window a 20 s wait — see transcribeLock.js.
const LOCK_DIR = process.env.QM_WHISPER_LOCK || null;
const _lock = require('./transcribeLock').createTranscribeLock(LOCK_DIR, {
  log: (m) => { try { process.stderr.write(`[whisper] ${m}\n`); } catch {} },
});
const acquireTranscribeLock = () => _lock.acquire();
const releaseTranscribeLock = (held) => _lock.release(held);
const OVERLAP_SEC = 1;                 // keep a 1s tail so words aren't cut mid-window
const WINDOW_BYTES  = WINDOW_SEC  * SAMPLE_RATE * BYTES_PER_SAMPLE;
const OVERLAP_BYTES = OVERLAP_SEC * SAMPLE_RATE * BYTES_PER_SAMPLE;
const WINDOW_SAMPLES = WINDOW_SEC * SAMPLE_RATE;   // constant transcribe length

// whisper.cpp defaults to ~4 threads, which makes even tiny.en run SLOWER than
// real-time on a busy machine — the backlog then grows unbounded and the tail of
// the meeting is lost on stop. Give it a healthy slice of the CPU (capped so we
// don't peg every core and thermally throttle). Env override for tuning/testing.
const N_THREADS = Math.max(2, Math.min(
  parseInt(process.env.QM_WHISPER_THREADS || '', 10) || 8,
  (os.cpus() || []).length || 4
));

// whisper.cpp rebuilds its compute graph and reallocates its buffers whenever the
// input length changes ("graph has different number of nodes"). That thrash makes
// the first inference of every window slow enough to stall a short meeting. Feed a
// CONSTANT-length buffer every time so the graph is built once at warm-up and
// reused. Zero-padding reads as silence. Callers guarantee `f32` never exceeds
// WINDOW_SAMPLES (flush() slices at most one window), so this only ever pads — the
// truncate branch is a safety net, not a normal path (truncating would drop audio).
function padToWindow(f32) {
  if (f32.length === WINDOW_SAMPLES) return f32;
  if (f32.length > WINDOW_SAMPLES) return f32.subarray(0, WINDOW_SAMPLES);
  const out = new Float32Array(WINDOW_SAMPLES);
  out.set(f32);
  return out;
}

// ── Voice-activity gate ──────────────────────────────────────────────────────
// whisper.transcribe() is the expensive part (pegs CPU). In a meeting each
// channel is silent most of the time — you listen ⇒ mic quiet; they listen ⇒
// system quiet — so skipping whisper on silent windows is the single biggest CPU
// saver on weak/thermally-limited laptops. Cheap energy VAD, no model needed.
const VAD_ENABLED = process.env.QM_VAD_OFF !== '1';
// Bumped from 0.012/-38dBFS: at that gate a channel carrying only room echo /
// system-audio bleed (observed rms≈0.0118) still crossed the threshold, so we
// burned a full ~10s encode on it just to get back "[no audio]". Real meeting
// speech sits well above ~-36dBFS, so 0.016 skips the noise-only channel while
// keeping genuine talk. And require ~0.5s of active audio (not 0.2s) so brief
// blips (a cough, a keyboard clack) don't trigger an encode.
const VAD_RMS_THRESHOLD = parseFloat(process.env.QM_VAD_THRESHOLD || '0.016'); // ≈ -36 dBFS
const VAD_FRAME = Math.floor(0.02 * SAMPLE_RATE);   // 20 ms frames
const VAD_MIN_SPEECH_FRAMES = parseInt(process.env.QM_VAD_MIN_FRAMES || '', 10) || 25; // ~0.5s of active audio

// whisper emits NON-SPEECH annotations as fully-bracketed tokens — "[BLANK_AUDIO]",
// "[no audio]", "(machine whirring)", "[typing]", "(music)", "*silence*" — when a
// window has no real speech. They're noise, not transcript, so we drop them (they
// were polluting the meeting notes). Heuristic: text entirely wrapped in [] / ()
// / ** , or with no letters at all, is an annotation — real speech never is.
function isNonSpeechMarker(t) {
  const s = String(t || '').trim().replace(/^[*\s]+|[*\s]+$/g, '');
  if (!s) return true;
  if (/^[[(][^\])]*[\])]$/.test(s)) return true;   // [BLANK_AUDIO], (machine whirring), [no audio]
  if (!/[a-z]/i.test(s)) return true;              // punctuation/blank only
  return false;
}

// On a silent or noisy window the model sometimes writes one of its own control
// tokens as ORDINARY text — "<|endoftext|>" showed up in meeting transcripts,
// twice in one podcast, once as a whole line. It is not the special token
// leaking (whisper.cpp keeps ids ≥ eot out of segment text): the literal
// characters are predicted as several plain BPE pieces ("<|", "end", "of",
// "text", "|>"), so they get a timestamp, pass the bracket filters above, and
// the diarizer hands them a speaker. Strip every "<|…|>" run from the text (a
// segment that was only that is then dropped as empty) and skip the run in the
// per-word list, where it spans several tokens.
const CONTROL_TOKEN_RE = /<\|[^<>|]*\|>/g;
function stripControlTokens(t) {
  return String(t || '').replace(CONTROL_TOKEN_RE, ' ').replace(/\s+/g, ' ').trim();
}

// whisper's most infamous failure on noise/music/cross-talk is the REPETITION
// LOOP: "no, no, no, no…" ×100, "T-T-T-T…", "I'm going to say that I'm going to
// say that…". These have a mathematical signature real speech never has — the
// text compresses absurdly well (a loop deflates 5-15×; normal English ~1.5-2×)
// and its unique-word ratio collapses. Gate on both. Length floor of 60 chars so
// genuine emphasis ("no, no, no!") is never touched.
function isRepetitionLoop(text) {
  const s = String(text || '').trim();
  if (s.length < 60) return false;
  try {
    const ratio = s.length / zlib.deflateSync(Buffer.from(s, 'utf8')).length;
    if (ratio > 3.2) return true;
  } catch { /* deflate failure — fall through to the word test */ }
  const words = s.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);
  if (words.length >= 12 && new Set(words).size / words.length < 0.3) return true;
  return false;
}

// whisper's OTHER classic failure on a near-silent channel (a listener's mic,
// room tone, a keyboard clack) is a lone interjection: "BAM!", "HUH?", "AHHH!".
// A very SHORT segment that is only a NON-LEXICAL exclamation is dropped: even
// when real, it is noise in meeting notes. Words are not on this list any more —
// "Okay, go ahead. Yeah.", "Thank you.", "Right.", "Bye bye." are replies, and
// in a two-person call they are usually the OTHER person's turn, which is what
// the diarizer needs to see. The silent-channel inventions those words used to
// stand for ("You", "Thank you." on room tone) are caught by the voice gate in
// flush() instead: they have no speech under them.
const INTERJECTIONS = new Set([
  'huh', 'hah', 'ha', 'bam', 'boom', 'ahh', 'ah', 'ahhh', 'ugh', 'hmm', 'hm',
  'mmm', 'mm', 'oh', 'ooh', 'whoa', 'yo', 'ow', 'ouch', 'psst',
  'shh', 'uh', 'um', 'er', 'eh', 'aha', 'oops', 'phew', 'yay', 'woo', 'yikes',
]);
function isLoneInterjection(text) {
  const norm = String(text || '').toLowerCase().replace(/[^a-z ]+/g, '').replace(/\s+/g, ' ').trim();
  if (!norm) return true;
  if (norm.length > 10) return false;   // only guard SHORT fragments
  return INTERJECTIONS.has(norm);
}

function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function arg(name, def) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : def; }

const speaker   = arg('--speaker', 'Me');
const modelPath = arg('--model');
const language  = arg('--language', 'en');
const useGpu    = process.argv.includes('--gpu');
// Testing convenience: read PCM from a file instead of stdin (Windows PowerShell
// can't pipe binary via `<`). In the app we always use stdin.
const fileArg   = arg('--file');
// Vocabulary priming: the user's custom dictionary (their product names, jargon,
// teammates) passed as whisper's initial_prompt — biases recognition toward these
// exact spellings the same way Deepgram keyterms did ("picofarads" stops coming
// out as "Pico ferrets"). With no_context=true it re-applies to every window.
const promptArg = arg('--prompt');
// Neural VAD (Silero, --vad <model.onnx>): classifies speech vs mere sound, so
// typing/music/hum never reach whisper (the source of hallucination loops). The
// energy VAD below stays as the fallback when the model isn't available.
const vadModelArg = arg('--vad');
let vad = null;
if (vadModelArg) { try { vad = require('./vad'); } catch { /* energy fallback */ } }
const SILERO_MIN_SPEECH_MS = parseInt(process.env.QM_SILERO_MIN_MS || '', 10) || 350;
const SILERO_THRESHOLD = parseFloat(process.env.QM_SILERO_THRESHOLD || '0.5');

// Diarization (far-end speaker separation) — only the parent's "others" channel
// is spawned with --diarize. When on, we compute a speaker x-vector per emitted
// segment and attach it; the parent clusters them post-hoc (lib/diarize.js). The
// mic ("Me") channel never needs this — it's already one known speaker.
const DIARIZE = process.argv.includes('--diarize');
// Per-WORD timestamps (far-end channel only). When on, we ask whisper for
// token-level times and attach a `words` array to each segment so the parent's
// diarizer can split a segment at a mid-window speaker change. Costs extra decode
// (DTW), so it is opt-in per channel.
const WORD_TIMES = process.argv.includes('--word-times');
const EMB_CACHE = arg('--emb-cache');   // where transformers.js caches the model
const EMB_MIN_SEC = 0.6;                // segments shorter than this give noisy x-vectors
let embedder = null;
if (DIARIZE) { try { embedder = require('./embedder'); } catch (e) { /* diarization off */ } }

// Decoding params tuned for LIVE on-device transcription. Whisper's DEFAULTS are
// built for offline accuracy and are far too slow here (10–44 s per 12 s window,
// growing): beam search + temperature fallback + a full 30 s encoder pass every
// call. We trade a little accuracy for staying ahead of real-time:
//   • strategy GREEDY + best_of/beam_size 1 → no beam search.
//   • temperature 0 + temperature_inc 0 → NO fallback retries (kills the 40 s+
//     spikes where whisper re-decodes a hard window at 6 rising temperatures).
//   • no_context true → each window is independent. This is what stops per-call
//     latency from CREEPING UP as decoder context accumulates across the meeting.
//   • audio_ctx sized to the window → the encoder is the single biggest cost and
//     by default always processes a full 30 s of mel; capping it to just cover
//     our window (+3 s headroom, hard-capped at whisper's 1500) ~halves encode.
//   • suppress_blank / suppress_non_speech_tokens → the model never emits
//     "[BLANK_AUDIO]" / "(birds chirping)" noise in the first place.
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
  format: 'detail',   // gives a per-segment `confidence` we use to drop hallucinations
  // Per-word timestamps for the diarizer's mid-segment speaker split. split_on_word
  // makes whisper break tokens on word boundaries, so each token ≈ a word.
  ...(WORD_TIMES ? { token_timestamps: true, split_on_word: true } : {}),
  ...(promptArg ? { initial_prompt: promptArg } : {}),
};

// whisper invents repetitive filler ("I'm going to do it" ×6, "the" ×3) on
// LOW-signal audio — the quiet channel while you're mostly listening. Two guards:
//   1. voice gate — the VAD's per-frame speech flags (speechProfile) must show
//      voice under the segment's own span. Hallucinations sit on silent frames;
//      real speech, however whisper scores it, does not. See flush().
//   2. repeat guard — the bursts are back-to-back identical copies, so we drop a
//      segment whose normalized text matches the one just emitted on this channel.
// The fixed confidence floors that used to stand in for (1) are OFF by default:
// in one podcast they dropped "Stupid person." (0.80 < 0.8), "Right." (0.71),
// "Bye bye." (0.30), "Okay go ahead, yup." (0.51) — all real, all on voiced
// audio. They stay as env-only escape hatches (QM_WHISPER_MIN_CONFIDENCE,
// QM_WHISPER_SHORT_MIN_CONFIDENCE for 1-2 word segments).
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

// s16le PCM bytes → Float32 samples in [-1, 1] (what whisper.cpp expects).
function toFloat32(buf) {
  const n = Math.floor(buf.length / BYTES_PER_SAMPLE);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * BYTES_PER_SAMPLE) / 32768;
  return out;
}

// Speech gate. Prefers the Silero neural VAD (knows speech from mere SOUND —
// typing/music/hum score near zero, so whisper never sees the audio that makes
// it hallucinate); falls back to the cheap energy VAD when the model isn't
// loaded. Requires ~350 ms of detected speech to run whisper on the window.
// Where the speech is in a window: `speech` is the window-level gate (skip whisper
// on silence), `flags` marks every frame that carries speech (Silero: 32 ms
// frames; energy fallback: 20 ms). The flags are what the per-segment gate in
// flush() reads — "is there speech under the audio whisper says this came from".
async function speechProfile(f32) {
  if (!VAD_ENABLED) return { speech: true, flags: null, frameSamples: 0 };
  if (vad && vad.ready) {
    try {
      const flags = await vad.speechFrames(f32, SILERO_THRESHOLD);
      if (flags) {
        let n = 0; for (let i = 0; i < flags.length; i++) n += flags[i];
        return { speech: n * vad.FRAME / SAMPLE_RATE * 1000 >= SILERO_MIN_SPEECH_MS, flags, frameSamples: vad.FRAME };
      }
    } catch { /* model hiccup — energy fallback below */ }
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

let pending = Buffer.alloc(0);   // audio bytes not yet transcribed
let cursorSec = 0;               // absolute audio-time at the start of `pending`
let tailSec = 0;                 // how much of the NEXT window is the re-fed overlap tail (already transcribed)
let lastEmittedText = '';        // normalized text of the last emitted segment (drop repeats)
// The previous window's LAST emitted word — { chunkMs, reachMs } — or null when
// it emitted nothing. Bounds how much of the re-fed tail counts as covered
// (coveredReach): whisper stopping early must not turn the tail into a dedup zone.
let prevWindow = null;
let busy = false;
let ready = false;               // true once the model is warmed up (graph built)
let stopRequested = false;
let ended = false;
let _loggedShape = false;        // one-time dump of the transcribe() return shape

// Diagnostics → stderr, surfaced by the main process as [localMeeting:… stderr].
function dbg(msg) { try { process.stderr.write(`[whisper:${speaker}] ${msg}\n`); } catch {} }

// ── Silence-aligned window cutting ───────────────────────────────────────────
// Fixed windows slice sentences mid-word ("...the terminates are" / "work
// entry."). Instead, once at least HALF a window has accumulated, look for a
// ≥300 ms quiet gap and cut THERE — segments become complete utterances. Only
// when no pause shows up by the full window size do we hard-cut like before.
const MIN_WINDOW_BYTES = Math.max(OVERLAP_BYTES * 2, Math.floor(WINDOW_BYTES / 2));
const CUT_FRAME_BYTES = Math.floor(0.02 * SAMPLE_RATE) * BYTES_PER_SAMPLE;   // 20 ms
const CUT_RMS = parseFloat(process.env.QM_CUT_RMS || '0.008');
const CUT_MIN_RUN = 15;                                                      // 300 ms of quiet
function findSilenceCut(buf, minBytes, maxBytes) {
  const end = Math.min(buf.length, maxBytes);
  let run = 0;
  for (let off = minBytes; off + CUT_FRAME_BYTES <= end; off += CUT_FRAME_BYTES) {
    let sum = 0;
    const n = CUT_FRAME_BYTES / BYTES_PER_SAMPLE;
    for (let i = 0; i < n; i++) { const v = buf.readInt16LE(off + i * BYTES_PER_SAMPLE) / 32768; sum += v * v; }
    if (Math.sqrt(sum / n) < CUT_RMS) {
      if (++run >= CUT_MIN_RUN) return off + CUT_FRAME_BYTES;   // cut inside the pause
    } else run = 0;
  }
  return -1;
}

async function flush(final = false) {
  // Once stop is requested we're always in "final" mode — drain everything,
  // including the last partial (< one window) chunk. Threading this through the
  // re-invocations below matters: without it a stop that lands mid-transcribe
  // would leave the final partial window un-transcribed (the tail goes missing)
  // and finishUp() would never fire, so the process would idle until it's killed.
  const isFinal = final || stopRequested;
  if (busy || !ready) return;   // don't run whisper before warm-up (avoids concurrent calls)
  if (pending.length === 0) { if (stopRequested) finishUp(); return; }

  // Decide how much to consume — AT MOST one window per pass (grabbing more and
  // truncating silently dropped audio when a backlog built up; the drain loop in
  // `finally` handles the rest). Prefer cutting at a silence gap so segments are
  // complete utterances; hard-cut at the full window only when speech never pauses.
  let take;
  let cutAtSilence = false;
  if (isFinal) {
    take = Math.min(pending.length, WINDOW_BYTES);
  } else if (pending.length >= WINDOW_BYTES) {
    const cut = findSilenceCut(pending, MIN_WINDOW_BYTES, WINDOW_BYTES);
    if (cut > 0) { take = cut; cutAtSilence = true; } else take = WINDOW_BYTES;
  } else if (pending.length >= MIN_WINDOW_BYTES) {
    const cut = findSilenceCut(pending, MIN_WINDOW_BYTES, pending.length);
    if (cut <= 0) return;         // speech still flowing — wait for a pause or a full window
    take = cut; cutAtSilence = true;
  } else {
    return;                        // not enough audio yet
  }
  busy = true;

  const chunk = pending.subarray(0, take);
  const chunkStartSec = cursorSec;
  // The first `coveredSec` of this window is the overlap tail the previous window
  // already transcribed (0 after a silence cut, which re-feeds nothing).
  const coveredSec = tailSec;
  // A silence-aligned cut needs no overlap (nothing was chopped mid-word — and
  // skipping it also kills boundary-duplicate words). Hard cuts keep the 1s tail.
  const keepOverlap = !isFinal && !cutAtSilence && take > OVERLAP_BYTES;
  const advanceBytes = keepOverlap ? take - OVERLAP_BYTES : take;
  pending  = pending.subarray(advanceBytes);
  cursorSec += advanceBytes / (SAMPLE_RATE * BYTES_PER_SAMPLE);
  tailSec = keepOverlap ? OVERLAP_SEC : 0;

  const f32 = toFloat32(chunk);
  const chunkMs = f32.length / SAMPLE_RATE * 1000;

  // Diagnostics: is there any signal in this window? (peak/RMS amplitude) and did
  // the VAD gate treat it as speech? This distinguishes "audio is silent" (capture
  // problem) from "audio has signal but whisper produced nothing" (API/model).
  let peak = 0, sumSq = 0;
  for (let i = 0; i < f32.length; i++) { const a = f32[i] < 0 ? -f32[i] : f32[i]; if (a > peak) peak = a; sumSq += f32[i] * f32[i]; }
  const rms = f32.length ? Math.sqrt(sumSq / f32.length) : 0;
  const profile = await speechProfile(f32);
  const speech = profile.speech;
  dbg(`window ${(f32.length / SAMPLE_RATE).toFixed(1)}s peak=${peak.toFixed(3)} rms=${rms.toFixed(4)} speech=${speech}${vad && vad.ready ? ' (silero)' : ''}${isFinal ? ' (final)' : ''}`);

  // Silent window → skip whisper entirely (the CPU win). We still advanced the
  // cursor above, and the 1 s overlap tail stays in `pending`, so speech landing
  // on a window boundary is picked up by the next window.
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
    // One-time: dump exactly what smart-whisper returned so we can see the shape.
    if (!_loggedShape) {
      _loggedShape = true;
      const kind = Array.isArray(segments) ? `array[${segments.length}]` : typeof segments;
      dbg(`transcribe() returned ${kind}; first=${JSON.stringify((segments || [])[0] ?? null).slice(0, 240)}`);
    }
    const list = Array.isArray(segments) ? segments : (segments ? [segments] : []);
    let emitted = 0;
    let windowLast = null;   // becomes prevWindow for the next pass (null = nothing emitted)
    for (const s of list) {
      // Tolerate shape variants: text under text/speech; times under from/to,
      // start/end, or t0/t1 (ms). smart-whisper's exact shape wasn't verified.
      let text = stripControlTokens((s && (s.text ?? s.speech ?? s.transcript)) || '');
      // Every drop below leaves a receipt. A window that logged "N raw, 0 emitted"
      // with no reason cost us a 26 s blackout that nobody could diagnose.
      if (!text || isNonSpeechMarker(text)) { dbg(`drop non-speech marker: "${String(text).slice(0, 24)}"`); continue; }   // [BLANK_AUDIO]/(noise), "<|endoftext|>"
      if (isRepetitionLoop(text)) { dbg(`drop repetition loop (${text.length} chars): "${text.slice(0, 60)}…"`); continue; }
      if (isLoneInterjection(text)) { dbg(`drop interjection: "${text.slice(0, 24)}"`); continue; }  // "BAM!"/"HUH?"/"Ahh." — non-lexical only
      const conf = Number(s.confidence ?? s.p ?? 1);
      // Timestamps are window-relative ms. CLAMP them to the real (un-padded) chunk:
      // whisper hands back `to: 30000` on a 6 s window — its 30 s mel frame, not the
      // audio — and one such end used to poison the overlap dedup for the next 30 s
      // of speech (the "they said two sentences, it caught the third" report).
      let fromMs = clampMs(s.from ?? s.start ?? s.t0, chunkMs, 0);
      const toMs = Math.max(fromMs, clampMs(s.to ?? s.end ?? s.t1, chunkMs, fromMs));

      // Per-word times (far-end channel) so the parent can split this segment at a
      // mid-window speaker change. Tokens carry from/to (ms, window-relative, same
      // base as the segment) when token_timestamps is on; skip whisper's bracketed
      // special tokens ([_BEG_], timestamp markers) and empties. Tokens are BPE
      // pieces — mergeTokens joins "'t" and "?" back onto the word they belong to,
      // so the diarizer never splits a speaker change inside "Isn't" or "jealous?".
      let words = null;
      if (WORD_TIMES && Array.isArray(s.tokens)) {
        words = [];
        let inCtl = false;   // inside a literal "<|…|>" run (see stripControlTokens)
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

      // Overlap dedup, by COVERAGE, not by the model's last end time: the first
      // `coveredSec` of a hard-cut window was in the previous window's audio and
      // was transcribed there — as far as that transcription got (reachMs). With
      // word times, trim the leading words that sit in that reach (whisper likes
      // to re-say the tail from context: "It's gonna be just fine, baby." twice);
      // without them, drop a segment that mostly does. When the previous window
      // emitted nothing, or stopped short of its tail, the tail is new audio.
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

      // Hallucination gate on EVIDENCE, not on whisper's opinion of itself: real
      // speech has voice under it. Whisper's classic inventions ("You", "Thank you.",
      // "BAM!") sit on frames the VAD called silent, and real speech that whisper
      // scored low ("Stupid person." 0.80, "Right." 0.71, "Bye bye." 0.30 in one
      // podcast) has the voice to show for it. Need at least the window-level speech
      // minimum inside the segment's span, or half the span for short segments.
      const spanMs = toMs - fromMs;
      const voiced = speechMsIn(profile, fromMs, toMs, SAMPLE_RATE);
      if (!hasVoice(voiced, spanMs, SILERO_MIN_SPEECH_MS)) {
        dbg(`drop no voice under it (${Math.round(voiced)}ms of ${Math.round(spanMs)}ms): "${text.slice(0, 48)}"`); continue;
      }
      // Optional fixed confidence floors (env-only; off by default — they dropped
      // real speech, and the voice gate above is the calibrated replacement).
      const wordCount = text.split(/\s+/).filter(Boolean).length;
      const floor = wordCount <= 2 ? Math.max(MIN_CONFIDENCE, SHORT_MIN_CONFIDENCE) : MIN_CONFIDENCE;
      if (floor > 0 && Number.isFinite(conf) && conf < floor) { dbg(`drop low-conf ${conf.toFixed(2)}<${floor}: "${text.slice(0, 48)}"`); continue; }
      const norm = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (norm && norm === lastEmittedText) { dbg(`drop repeat: "${text.slice(0, 48)}"`); continue; }
      if (isRecurringFillerWord(text, _oneWordSeen)) { dbg(`drop recurring one-word line: "${text.slice(0, 48)}"`); continue; }
      lastEmittedText = norm;

      const start = +(chunkStartSec + fromMs / 1000).toFixed(2);
      const end   = +(chunkStartSec + toMs   / 1000).toFixed(2);

      // Diarization: fingerprint this segment's voice so the parent can cluster the
      // far-end speakers apart. Slice the segment's own audio out of the window's
      // real (un-padded) f32; skip very short slices (unreliable x-vectors).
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
      // voicedMs: the VAD's count of speech under this line (null without a
      // VAD) — the parent sums it per channel to decide whether the mic carried
      // enough voice to be a speaker at all.
      emit({ type: 'segment', speaker, text, final: true, start, end, confidence: conf, embedding, voicedMs: voiced == null ? null : Math.round(voiced), ...(wordsOut ? { words: wordsOut } : {}) });
      emitted++;
      // Where this window's transcription reached: the last word's START (whisper
      // pins the last token's end to the window edge), or the segment end when
      // there are no word times (the mic channel) — that end is clamped to the
      // chunk, so a short segment still reports honestly.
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
    else flush(isFinal).catch(() => {});  // drain any further windows (incl. the final partial)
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
  flush(true).catch(() => {});   // transcribe whatever's left
}

// Audio source: a file (--file, for standalone testing) or stdin (the app).
const input = fileArg ? fs.createReadStream(fileArg) : process.stdin;
input.on('data', (buf) => { pending = Buffer.concat([pending, buf]); flush().catch(() => {}); });
input.on('end', stop);           // EOF (parent closed the pipe, or file finished)
input.on('error', (e) => { emit({ type: 'error', error: `input: ${e.message}` }); stop(); });
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

// Warm up the model on a constant-size silent buffer BEFORE we start transcribing
// real audio — this builds the whisper compute graph and allocates its buffers up
// front, so the first real window transcribes fast instead of stalling. Audio that
// arrives during warm-up just accumulates in `pending` (flush is gated on `ready`).
(async () => {
  const t0 = Date.now();
  try {
    // Warm-ups collide too — both channels spawn together and each builds the
    // full compute graph; serialize them like real transcribes.
    const _held = await acquireTranscribeLock();
    try {
      const { result } = await whisper.transcribe(new Float32Array(WINDOW_SAMPLES), TRANSCRIBE_PARAMS);
      await result;
    } finally { releaseTranscribeLock(_held); }
    dbg(`warmed up in ${Date.now() - t0}ms (n_threads=${N_THREADS} audio_ctx=${AUDIO_CTX} prompt=${promptArg ? `${promptArg.length} chars` : 'off'})`);
  } catch (e) {
    dbg(`warmup failed (continuing): ${e && e.message}`);
  }
  // Load the diarization embedder in parallel with going live — segments emitted
  // before it's ready simply carry no embedding and the parent falls back to a
  // single far-end speaker for those. Best-effort: failure just disables diarization.
  if (DIARIZE && embedder) {
    embedder.initEmbedder({ cacheDir: EMB_CACHE }).then((ok) => {
      dbg(`diarization embedder ${ok ? 'ready' : 'unavailable'}`);
    }).catch(() => {});
  }
  // Load the neural VAD in parallel too — windows gated before it's ready just
  // use the energy fallback; once loaded, non-speech audio stops reaching whisper.
  if (vad && vadModelArg) {
    vad.initVad(vadModelArg).then((ok) => {
      // Surface to STDOUT (not just stderr) so the parent logs VAD status in the
      // main [localMeeting] stream — energy fallback is the #1 hallucination cause.
      emit({ type: 'status', status: ok ? 'silero-ready' : 'silero-unavailable', speaker });
      dbg(`silero vad ${ok ? 'ready' : 'UNAVAILABLE — energy fallback (hallucination risk): ' + (vad.initError && vad.initError.message || '?')}`);
    }).catch(() => {});
  }
  ready = true;
  emit({ type: 'status', status: 'listening', speaker });
  flush().catch(() => {});   // process anything that piled up during warm-up
})();
