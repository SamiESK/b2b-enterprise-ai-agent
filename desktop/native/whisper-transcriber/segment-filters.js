'use strict';

function clampMs(ms, chunkMs, fallback = 0) {
  const v = Number(ms);
  if (!Number.isFinite(v)) return Math.max(0, Math.min(chunkMs, fallback));
  return Math.max(0, Math.min(chunkMs, v));
}

function speechMsIn(profile, fromMs, toMs, sampleRate = 16000) {
  if (!profile || !profile.flags || !profile.frameSamples) return null;
  const frameMs = profile.frameSamples / sampleRate * 1000;
  const a = Math.max(0, Math.floor(fromMs / frameMs));
  const b = Math.min(profile.flags.length, Math.ceil(toMs / frameMs));
  let n = 0; for (let i = a; i < b; i++) n += profile.flags[i];
  return n * frameMs;
}

function hasVoice(voicedMs, spanMs, minSpeechMs) {
  if (voicedMs == null) return true;
  return voicedMs >= Math.min(minSpeechMs, spanMs / 2);
}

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

function coveredReach(coveredMs, prev) {
  if (!(coveredMs > 0) || !prev) return 0;
  const tailStart = prev.chunkMs - coveredMs;
  return Math.max(0, Math.min(coveredMs, prev.reachMs - tailStart));
}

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

function mostlyCovered(fromMs, toMs, coveredMs) {
  return coveredMs > 0 && (fromMs + toMs) / 2 < coveredMs;
}

const REPLY_WORDS = new Set([
  'ok', 'okay', 'yeah', 'yes', 'yep', 'yup', 'no', 'nope', 'nah', 'right', 'sure',
  'exactly', 'absolutely', 'definitely', 'totally', 'perfect', 'great', 'awesome',
  'cool', 'nice', 'thanks', 'correct', 'true', 'agreed', 'alright', 'hello', 'hi',
  'hey', 'bye', 'goodbye', 'so', 'well', 'and', 'but', 'really', 'interesting',
  'wow', 'wait', 'sorry', 'what', 'why', 'how', 'when', 'where', 'who', 'sounds',
  'good', 'fine', 'done', 'got', 'gotcha', 'amazing', 'hmm', 'mhm', 'uh', 'um',
]);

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
