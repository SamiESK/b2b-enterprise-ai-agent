'use strict';


const { CUE_PHRASES, normalise } = require('./dictationCues');

const FILLERS = new Set(['um', 'uh', 'erm', 'er', 'hmm', 'hm', 'like', 'you', 'know', 'i', 'mean', 'actually', 'basically', 'literally', 'right', 'okay', 'ok', 'so', 'well', 'just', 'anyway']);

const CUE_WORDS = new Set(['no', 'nope', 'wait', 'sorry', 'actually', 'rather', 'or', 'i', 'mean', 'meant', 'said', 'scratch', 'that', 'delete', 'strike', 'make', 'change', 'instead', 'correction', 'my', 'bad', 'never', 'mind', 'nevermind', 'forget', 'it', 'what', 'hold', 'on', 'let', 'me', 'rephrase', 'not', 'you', 'know']);

const _cueGlobal = new RegExp(`\\b(?:${CUE_PHRASES.map(p => p.replace(/\s+/g, '\\s+')).join('|')})\\b`, 'gi');
const _standaloneNoGlobal = /(?:^|[,.;:!?—–-])\s*no\s*(?=[,.;:!?—–-]|$)/gi;

const norm = w => w.replace(/^[^\w'’]+|[^\w'’]+$/g, '').replace(/['’]/g, '');
const words = s => String(s || '').toLowerCase().split(/\s+/).map(norm).filter(Boolean);

const NUMBER_WORDS = /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|half|quarter|percent)\b/i;
const isNumeric = w => /^\d[\d:.,%]*(?:am|pm|st|nd|rd|th|s)?$/.test(w);

function correctionTail(text) {
  const src = String(text || '');
  const split = s => normalise(s).split(' ').filter(Boolean);
  let tailWords = null;
  let end = -1;
  const n = normalise(src);
  for (const m of n.matchAll(_cueGlobal)) end = Math.max(end, m.index + m[0].length);
  if (end >= 0) tailWords = split(n.slice(end));
  for (const m of src.matchAll(_standaloneNoGlobal)) {
    const after = split(src.slice(m.index + m[0].length));
    if (!tailWords || after.length < tailWords.length) tailWords = after;
  }
  tailWords = tailWords || [];
  let i = 0;
  while (i < tailWords.length && CUE_WORDS.has(tailWords[i])) i++;
  return tailWords.slice(i);
}

function checkCleanup(input, output, opts = {}) {
  const { retentionMin, injectionMax, correction = false, correctionFloor = 0.25, tailMin = 0.5 } = opts;
  const inWords = words(input);
  const outWords = words(output);
  const outSet = new Set(outWords);
  const inSet = new Set(inWords);

  const meaningfulIn = inWords.filter(w => !FILLERS.has(w));
  const retention = meaningfulIn.filter(w => outSet.has(w)).length / Math.max(meaningfulIn.length, 1);
  const saidNumbers = NUMBER_WORDS.test(String(input || ''));
  const injection = outWords.filter(w => w.length > 3 && !inSet.has(w) && !(saidNumbers && isNumeric(w))).length / Math.max(outWords.length, 1);

  if (!outWords.length) return { ok: false, retention, injection, tail: null, reason: 'empty' };
  if (injection > injectionMax) return { ok: false, retention, injection, tail: null, reason: 'injection' };
  if (!correction) {
    return retention >= retentionMin
      ? { ok: true, retention, injection, tail: null, reason: null }
      : { ok: false, retention, injection, tail: null, reason: 'retention' };
  }

  if (retention < Math.min(correctionFloor, retentionMin)) {
    return { ok: false, retention, injection, tail: null, reason: 'retention' };
  }
  const tailMeaningful = correctionTail(input).filter(w => !FILLERS.has(w));
  if (!tailMeaningful.length) {
    return retention >= retentionMin
      ? { ok: true, retention, injection, tail: null, reason: null }
      : { ok: false, retention, injection, tail: null, reason: 'retention' };
  }
  const outNorm = new Set(normalise(output).split(' ').filter(Boolean));
  const tail = tailMeaningful.filter(w => outNorm.has(w)).length / tailMeaningful.length;
  if (tail < tailMin) return { ok: false, retention, injection, tail, reason: 'correction_lost' };
  return { ok: true, retention, injection, tail, reason: null };
}

module.exports = { checkCleanup, correctionTail, FILLERS };
