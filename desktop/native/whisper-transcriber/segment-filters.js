'use strict';
/**
 * Pure pieces of the whisper sidecar's per-segment emit filter (transcribe.js),
 * split out so they can be unit-tested — transcribe.js loads the model on
 * require and cannot be imported by a test.
 *
 * Every rule here is about ONE window of audio, with times in window-relative
 * milliseconds. Nothing in here consults the model's opinion of itself
 * (confidence): the evidence is the audio (VAD flags) and the geometry (what the
 * previous window already covered).
 */

/** Clamp a whisper timestamp to the real, un-padded chunk. whisper returns `to: 30000`
 * on a 6 s window — the end of its 30 s mel frame, not of the audio — and any
 * arithmetic on an unclamped end is wrong by up to 24 s. */
function clampMs(ms, chunkMs, fallback = 0) {
  const v = Number(ms);
  if (!Number.isFinite(v)) return Math.max(0, Math.min(chunkMs, fallback));
  return Math.max(0, Math.min(chunkMs, v));
}

/** Milliseconds of flagged speech inside [fromMs, toMs) of the window, or null when
 * there are no flags (VAD disabled) — the caller then has no evidence and keeps. */
function speechMsIn(profile, fromMs, toMs, sampleRate = 16000) {
  if (!profile || !profile.flags || !profile.frameSamples) return null;
  const frameMs = profile.frameSamples / sampleRate * 1000;
  const a = Math.max(0, Math.floor(fromMs / frameMs));
  const b = Math.min(profile.flags.length, Math.ceil(toMs / frameMs));
  let n = 0; for (let i = a; i < b; i++) n += profile.flags[i];
  return n * frameMs;
}

/** Voice gate: a segment is kept when the VAD saw at least `minSpeechMs` of speech
 * under it, or half its span when the span is shorter than that. `null` evidence
 * (no VAD) keeps. */
function hasVoice(voicedMs, spanMs, minSpeechMs) {
  if (voicedMs == null) return true;
  return voicedMs >= Math.min(minSpeechMs, spanMs / 2);
}

/** whisper's tokens are BPE pieces, not words: "Isn't" is " Isn" + "'t", "jealous?"
 * is " jealous" + "?". A piece that does not start with whitespace continues the
 * word before it. Handing pieces to the diarizer as words is how one person's
 * "Isn't it like a trademark to do that?" came back as three speakers
 * ("Isn" | "'t it like a trademark" | "to do that?"): the sub-word and the
 * punctuation each got their own time and their own region. */
function mergeTokens(tokens) {
  const words = [];
  for (const t of tokens) {
    const last = words[words.length - 1];
    if (last && !/^\s/.test(t.text)) { last.text += t.text; last.toMs = Math.max(last.toMs, t.toMs); }
    else words.push({ text: t.text, fromMs: t.fromMs, toMs: t.toMs });
  }
  return words;
}

const normWord = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/** How much of the re-fed tail the previous window's transcription actually
 * reached, in the new window's clock. The tail is only "already transcribed" as
 * far as the previous emission got: whisper stopping early — "I'm a" for a 6 s
 * window of two hosts talking over each other — used to leave the tail counted
 * as covered, and the next window then cut "When I did the show you were" as a
 * duplicate of words nobody had emitted. `prev` is the previous window's LAST
 * emitted word: its chunk length and where that word began (the inner edge —
 * whisper pins the last token's end to the window edge, so `to` proves nothing).
 * Null when the previous window emitted nothing, which covers none of the tail. */
function coveredReach(coveredMs, prev) {
  if (!(coveredMs > 0) || !prev) return 0;
  const tailStart = prev.chunkMs - coveredMs;
  return Math.max(0, Math.min(coveredMs, prev.reachMs - tailStart));
}

/** Overlap dedup with word times: the first `coveredMs` of a hard-cut window is the
 * previous window's tail. Drop the leading words whose midpoint sits inside the
 * part of it the previous window demonstrably transcribed (`reachMs`, see
 * coveredReach; defaults to the whole tail). A word that straddles the seam is
 * timed by whisper, not by us, and its midpoint can land a hair past the tail
 * while the previous window already said it ("…about this guy." | "guy, but I
 * disagree") — so when the seam is in play (something was cut, or the first
 * survivor starts inside the tail) and the first survivor is the word the previous
 * emission ended with, it goes too. Returns null when nothing survives, else the
 * kept words, the text rebuilt from them, and what was cut (for the log). */
function trimCovered(words, coveredMs, prevLastWord = '', reachMs = coveredMs) {
  const keep = words.findIndex((w) => (w.fromMs + w.toMs) / 2 >= reachMs);
  if (keep < 0) return null;
  const cut = words.slice(0, keep), rest = words.slice(keep);
  if (prevLastWord && rest.length && (cut.length || rest[0].fromMs < coveredMs) && normWord(rest[0].text) === prevLastWord) {
    cut.push(rest.shift());
    if (!rest.length) return null;
  }
  const text = rest.map((w) => w.text).join('').replace(/\s+/g, ' ').trim();
  return { cut, words: rest, text };
}

/** Overlap dedup without word times: drop a segment that mostly sits in the tail. */
function mostlyCovered(fromMs, toMs, coveredMs) {
  return coveredMs > 0 && (fromMs + toMs) / 2 < coveredMs;
}

// ── A ONE-WORD LINE THAT KEEPS COMING BACK ───────────────────────────────────
// A Windows meeting came out with "customary" as a whole line again and again,
// on both channels, over windows the VAD heard as speech — so the voice gate let
// every copy through, and the repeat guard only catches BACK-TO-BACK copies.
// People do say one word as a whole turn, over and over: "Okay." "Yeah."
// "Right." Nobody says "customary" on its own eight times in a call. So a
// single-word line whose word is not a common reply is kept the FIRST time on a
// channel (it may be real) and dropped every time after.
const REPLY_WORDS = new Set([
  'ok', 'okay', 'yeah', 'yes', 'yep', 'yup', 'no', 'nope', 'nah', 'right', 'sure',
  'exactly', 'absolutely', 'definitely', 'totally', 'perfect', 'great', 'awesome',
  'cool', 'nice', 'thanks', 'correct', 'true', 'agreed', 'alright', 'hello', 'hi',
  'hey', 'bye', 'goodbye', 'so', 'well', 'and', 'but', 'really', 'interesting',
  'wow', 'wait', 'sorry', 'what', 'why', 'how', 'when', 'where', 'who', 'sounds',
  'good', 'fine', 'done', 'got', 'gotcha', 'amazing', 'hmm', 'mhm', 'uh', 'um',
]);

/** True when `text` is a one-word line (not a common reply) this channel has
 *  already emitted once. Records the word in `seen` (a Map) either way. */
function isRecurringFillerWord(text, seen) {
  const words = String(text || '').toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);
  if (words.length !== 1) return false;
  const w = words[0];
  if (REPLY_WORDS.has(w) || w.length < 4) return false;
  const n = seen.get(w) || 0;
  seen.set(w, n + 1);
  return n >= 1;
}

module.exports = { clampMs, speechMsIn, hasVoice, mergeTokens, normWord, coveredReach, trimCovered, mostlyCovered, isRecurringFillerWord, REPLY_WORDS };
