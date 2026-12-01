import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';

// The whisper sidecar's per-segment emit filter. The pure rules live in
// segment-filters.js (tested directly); the wiring in transcribe.js is pinned by
// source shape, because that file loads the model on require.
//
// The regression behind all of this, from one podcast log (2026-09-04):
// whisper returned `"from":0,"to":30000` on a 6 s window. `lastEnd` took the
// 30 s at face value, and every segment for the next 26 s of continuous speech
// hit the silent `end <= lastEnd` drop — "they said two sentences, QuickMind
// caught the third". Five windows logged "N raw, 0 emitted" with no reason.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const { clampMs, speechMsIn, hasVoice, mergeTokens, normWord, coveredReach, trimCovered, mostlyCovered } =
  require_(path.resolve(DESKTOP, 'native', 'whisper-transcriber', 'segment-filters.js'));

const W = (text, fromMs, toMs) => ({ text, fromMs, toMs });

describe('whisper tokens are BPE pieces; the diarizer gets WORDS', () => {
  it("joins sub-word and punctuation pieces onto the word before them (\"Isn\" + \"'t\", \"jealous\" + \"?\")", () => {
    // The reported split: one person's "Isn't it like a trademark to do that?"
    // came back as "Isn" | "'t it like a trademark" | "to do that?" — the piece
    // "'t" had its own time and landed in its own region.
    const words = mergeTokens([W(' Isn', 0, 120), W("'t", 120, 200), W(' it', 200, 300), W(' like', 300, 450),
      W(' a', 450, 500), W(' trademark', 500, 900), W(' to', 900, 1000), W(' do', 1000, 1100), W(' that', 1100, 1300), W('?', 1300, 1400)]);
    expect(words.map((w) => w.text)).toEqual([" Isn't", ' it', ' like', ' a', ' trademark', ' to', ' do', ' that?']);
    expect(words[0]).toEqual(W(" Isn't", 0, 200));
    expect(words[7]).toEqual(W(' that?', 1100, 1400));
    const j = mergeTokens([W(' jealous', 0, 500), W('?', 500, 900), W(' A', 900, 1000)]);
    expect(j.map((w) => w.text)).toEqual([' jealous?', ' A']);
  });

  it('keeps a first piece without a leading space as its own word, and leaves spaced words alone', () => {
    expect(mergeTokens([W('Look,', 0, 400), W(" he's", 400, 700)]).map((w) => w.text)).toEqual(['Look,', " he's"]);
    expect(mergeTokens([])).toEqual([]);
  });

  it('normalises a word for the seam comparison', () => {
    expect(normWord(' guy,')).toBe('guy');
    expect(normWord('Guy.')).toBe('guy');
    expect(normWord('')).toBe('');
  });
});

describe('timestamps are clamped to the real chunk', () => {
  it('a 30 s end on a 6 s window becomes 6 s; NaN/undefined fall back; negatives floor at 0', () => {
    expect(clampMs(30000, 6000)).toBe(6000);
    expect(clampMs(5880, 6000)).toBe(5880);
    expect(clampMs(undefined, 6000, 0)).toBe(0);
    expect(clampMs(undefined, 6000, 1200)).toBe(1200);
    expect(clampMs('x', 6000, 7000)).toBe(6000);
    expect(clampMs(-40, 6000)).toBe(0);
  });

  it('a 3.3 s silence-cut window (padded to 6 s for whisper) clamps to 3.3 s, not to the padding', () => {
    expect(clampMs(6000, 3300)).toBe(3300);
  });
});

describe('overlap dedup is by coverage, so one bad end time can never black out the next window', () => {
  it('trims only the leading words whose midpoint sits in the re-fed tail', () => {
    // hard cut: the first 1000 ms of this window was the previous window's tail
    const words = [W(" It's", 0, 200), W(' gonna', 200, 450), W(' be', 450, 600), W(' just', 600, 800), W(' fine,', 800, 1050), W(' baby.', 1050, 1400), W(' Okay,', 1500, 1800), W(' go', 1800, 1950), W(' ahead.', 1950, 2300)];
    const t = trimCovered(words, 1000);
    expect(t.cut.map((w) => w.text.trim())).toEqual(["It's", 'gonna', 'be', 'just', 'fine,']);
    expect(t.text).toBe('baby. Okay, go ahead.');
    expect(t.words[0].fromMs).toBe(1050);
  });

  it('returns null when every word is in the tail (the "re-said" duplicate), and cuts nothing after a silence cut', () => {
    // whisper re-says the whole phrase from ~1 s of tail audio, so the word times
    // are squeezed into the tail: nothing has its midpoint past 1000 ms.
    const dup = [W(" It's", 0, 150), W(' gonna', 150, 350), W(' be', 350, 450), W(' just', 450, 650), W(' fine,', 650, 850), W(' baby.', 850, 1050)];
    expect(trimCovered(dup, 1000)).toBeNull();
    const t = trimCovered(dup, 0);
    expect(t.cut).toEqual([]);
    expect(t.text).toBe("It's gonna be just fine, baby.");
  });

  it('also drops the seam word the previous window already said, even when whisper times it past the tail', () => {
    // From the log: previous window ended "…a lot of bad things about this guy.";
    // this window re-said the tail and timed "guy," with its midpoint past 1 s.
    // Time trimmed 6 words and left "guy, but I disagree with you." — the word
    // the previous emission ended with, at the seam, is a duplicate.
    const words = [W(' I', 0, 100), W(' have', 100, 250), W(' bad', 250, 450), W(' things', 450, 650), W(' about', 650, 800),
      W(' this', 800, 950), W(' guy,', 950, 1150), W(' but', 1200, 1350), W(' I', 1350, 1400), W(' disagree', 1400, 1800), W(' with', 1800, 1900), W(' you.', 1900, 2100)];
    const t = trimCovered(words, 1000, 'guy');
    expect(t.text).toBe('but I disagree with you.');
    expect(t.cut).toHaveLength(7);
    // a different previous last word: nothing extra is cut
    expect(trimCovered(words, 1000, 'this').text).toBe('guy, but I disagree with you.');
    // the check only fires AT the seam — an interior word that happens to match is not touched
    const later = [W(' guy', 2000, 2200), W(' again', 2200, 2500)];
    expect(trimCovered(later, 1000, 'guy').text).toBe('guy again');
    // a word that starts inside the tail is a seam word even when nothing else was cut
    const straddle = [W(' guy,', 900, 1150), W(' but', 1200, 1350)];
    expect(trimCovered(straddle, 1000, 'guy').text).toBe('but');
    // and when the seam word was the only survivor, nothing survives
    expect(trimCovered([W(' this', 800, 950), W(' guy.', 950, 1150)], 1000, 'guy')).toBeNull();
  });

  it('the seam word comes from the last emission, in the sidecar', () => {
    const src = read('native', 'whisper-transcriber', 'transcribe.js');
    expect(src).toMatch(/trimCovered\(words, coveredMs, normWord\(lastEmittedText\.split\(' '\)\.pop\(\)\), reachMs\)/);
    expect(src).toMatch(/words = words\.length \? mergeTokens\(words\) : null;/);
  });

  it('the tail is covered only as far as the previous window actually transcribed', () => {
    // From the log: a 6 s window of two hosts talking over each other came back as
    // "I'm a" (last word starting at 600 ms), and the next window's leading 7 words
    // "When I did the show you were" were then cut as duplicates of speech nobody
    // had emitted. The previous emission never reached its tail, so the tail is new.
    expect(coveredReach(1000, { chunkMs: 6000, reachMs: 600 })).toBe(0);
    // stopped 400 ms into the tail: only that much is covered
    expect(coveredReach(1000, { chunkMs: 6000, reachMs: 5400 })).toBe(400);
    // reached the end: the whole tail, and never more than the tail
    expect(coveredReach(1000, { chunkMs: 6000, reachMs: 6000 })).toBe(1000);
    expect(coveredReach(1000, { chunkMs: 6000, reachMs: 9000 })).toBe(1000);
    // nothing emitted, or a silence cut (no tail): nothing is covered
    expect(coveredReach(1000, null)).toBe(0);
    expect(coveredReach(0, { chunkMs: 6000, reachMs: 6000 })).toBe(0);
  });

  it('trimCovered cuts by the reach, and still drops the seam duplicate by text', () => {
    const words = [W(' When', 0, 120), W(' I', 120, 200), W(' did', 200, 350), W(' the', 350, 450), W(' show', 450, 650),
      W(' you', 650, 800), W(' were', 800, 980), W(' twelve?', 1000, 1400), W(' We', 1500, 1650), W(' did', 1650, 1800)];
    // previous window stopped at "I'm a": reach 0 → nothing is a duplicate
    const kept = trimCovered(words, 1000, 'a', 0);
    expect(kept.cut).toEqual([]);
    expect(kept.text).toBe('When I did the show you were twelve? We did');
    // previous window reached 420 ms into the tail: only the words whose midpoint
    // sits under that go ("the" is 350-450, midpoint 400 — covered)
    expect(trimCovered(words, 1000, 'a', 420).text).toBe('show you were twelve? We did');
    // a midpoint exactly AT the reach is not under it
    expect(trimCovered(words, 1000, 'a', 400).text).toBe('the show you were twelve? We did');
    // default reach is the whole tail — the old behaviour, unchanged
    expect(trimCovered(words, 1000, 'a').text).toBe('twelve? We did');
    // the seam-word text check still uses the full tail: a survivor that starts
    // inside the tail and repeats the previous last word is a duplicate at any reach
    expect(trimCovered([W(' a', 900, 1150), W(' when', 1200, 1400)], 1000, 'a', 0).text).toBe('when');
  });

  it('the sidecar reports where each window reached and resets it when nothing was emitted', () => {
    const src = read('native', 'whisper-transcriber', 'transcribe.js');
    expect(src).toMatch(/const reachMs = coveredReach\(coveredMs, prevWindow\);/);
    expect(src).toMatch(/windowLast = \{ chunkMs, reachMs: words \? words\[words\.length - 1\]\.fromMs : toMs \};/);
    expect(src).toMatch(/prevWindow = windowLast;/);
    expect(src).toMatch(/mostlyCovered\(fromMs, toMs, reachMs\)/);
    // a throw leaves nothing emitted, so the next tail is uncovered
    expect(src).toMatch(/\} catch \(e\) \{\n\s*prevWindow = null;/);
  });

  it('without word times a segment is dropped only when it MOSTLY sits in the tail', () => {
    expect(mostlyCovered(0, 1400, 1000)).toBe(true);    // mid 700 < 1000: the tail fragment
    expect(mostlyCovered(0, 3500, 1000)).toBe(false);   // mid 1750: a real utterance that starts at the edge
    expect(mostlyCovered(0, 1400, 0)).toBe(false);      // silence cut: nothing was re-fed, nothing is covered
  });

  it('coverage is bounded by the overlap tail, never by a model timestamp', () => {
    // whatever whisper said the previous end was, the most a window can have
    // already covered is the 1 s tail — a 30 s "to" cannot reach the next window.
    const src = read('native', 'whisper-transcriber', 'transcribe.js');
    expect(src).not.toMatch(/lastEnd/);
    expect(src).toMatch(/const coveredSec = tailSec;/);
    expect(src).toMatch(/tailSec = keepOverlap \? OVERLAP_SEC : 0;/);
    expect(src).toMatch(/let fromMs = clampMs\(s\.from \?\? s\.start \?\? s\.t0, chunkMs, 0\);/);
    expect(src).toMatch(/const toMs = Math\.max\(fromMs, clampMs\(s\.to \?\? s\.end \?\? s\.t1, chunkMs, fromMs\)\);/);
    expect(src).toMatch(/const chunkMs = f32\.length \/ SAMPLE_RATE \* 1000;/);
  });
});

describe('the hallucination gate runs on voice under the segment, not on confidence', () => {
  const profile = (flags, frameSamples = 512) => ({ speech: true, flags: Uint8Array.from(flags), frameSamples });

  it('counts flagged speech inside the span (32 ms Silero frames)', () => {
    // 10 frames = 320 ms; speech in frames 3..7
    const p = profile([0, 0, 0, 1, 1, 1, 1, 1, 0, 0]);
    expect(speechMsIn(p, 0, 320)).toBe(160);
    expect(speechMsIn(p, 96, 256)).toBe(160);   // frames 3..7 exactly
    expect(speechMsIn(p, 0, 64)).toBe(0);       // frames 0..1: silence
    expect(speechMsIn(null, 0, 320)).toBeNull();
    expect(speechMsIn({ speech: true, flags: null, frameSamples: 0 }, 0, 320)).toBeNull();
  });

  it('keeps real speech whatever whisper scored it, drops inventions on silent frames, keeps when there is no VAD', () => {
    const MIN = 350;
    expect(hasVoice(1200, 1400, MIN)).toBe(true);    // "Stupid person." at conf 0.80 — voiced: kept
    expect(hasVoice(0, 1400, MIN)).toBe(false);      // "You" on room tone: no voice under it
    expect(hasVoice(160, 300, MIN)).toBe(true);      // a 300 ms "Bye!" needs only half its span voiced
    expect(hasVoice(100, 300, MIN)).toBe(false);
    expect(hasVoice(null, 1400, MIN)).toBe(true);    // no evidence either way → keep (VAD disabled)
  });

  it('the fixed confidence floors are off by default and env-only', () => {
    const src = read('native', 'whisper-transcriber', 'transcribe.js');
    expect(src).toMatch(/MIN_CONFIDENCE = parseFloat\(process\.env\.QM_WHISPER_MIN_CONFIDENCE \|\| '0'\)/);
    expect(src).toMatch(/SHORT_MIN_CONFIDENCE = parseFloat\(process\.env\.QM_WHISPER_SHORT_MIN_CONFIDENCE \|\| '0'\)/);
    expect(src).toMatch(/if \(floor > 0 && Number\.isFinite\(conf\) && conf < floor\)/);
    // and the voice gate is wired with the window's own profile
    expect(src).toMatch(/const profile = await speechProfile\(f32\);/);
    expect(src).toMatch(/const voiced = speechMsIn\(profile, fromMs, toMs, SAMPLE_RATE\);/);
    expect(src).toMatch(/if \(!hasVoice\(voiced, spanMs, SILERO_MIN_SPEECH_MS\)\)/);
  });

  it('the VAD exposes per-frame flags, and speechMs is derived from them', () => {
    const vad = read('native', 'whisper-transcriber', 'vad.js');
    expect(vad).toMatch(/async function speechFrames\(f32, threshold = 0\.5\)/);
    expect(vad).toMatch(/const flags = await speechFrames\(f32, threshold\);/);
    expect(vad).toMatch(/module\.exports = \{ initVad, speechFrames, speechMs, FRAME,/);
  });
});

describe('replies are not interjections', () => {
  const src = read('native', 'whisper-transcriber', 'transcribe.js');
  const setSrc = src.match(/const INTERJECTIONS = new Set\(\[([\s\S]*?)\]\);/)[1];
  const INTERJECTIONS = new Set(setSrc.split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean));
  const fnSrc = src.match(/function isLoneInterjection\(text\) \{[\s\S]*?\n\}/)[0];
  const isLoneInterjection = new Function('INTERJECTIONS', `${fnSrc}; return isLoneInterjection;`)(INTERJECTIONS);

  it('drops non-lexical exclamations', () => {
    for (const t of ['Ahh.', 'BAM!', 'HUH?', 'Hmm.', 'Ugh', 'Oh.']) expect(isLoneInterjection(t)).toBe(true);
  });

  it('keeps the words a second speaker answers with — the diarizer needs to see the turn', () => {
    for (const t of ['Okay, go ahead. Yeah.', 'Okay.', 'Yeah.', 'Thank you.', 'Right.', 'Bye bye.', 'You', 'No.', 'Yes.', 'Wow.', 'Hey.']) {
      expect(isLoneInterjection(t)).toBe(false);
    }
  });
});

describe('every drop leaves a receipt', () => {
  it('no `continue` in the emit loop is silent', () => {
    const src = read('native', 'whisper-transcriber', 'transcribe.js');
    let loop = src.slice(src.indexOf('for (const s of list) {'), src.indexOf('dbg(`transcribed window →'));
    // the per-token walk skips tokens, not segments — take it out before scanning
    const walkEnd = loop.indexOf('words = words.length ? mergeTokens(words) : null;');
    expect(walkEnd, 'token-walk end marker present').toBeGreaterThan(0);
    loop = loop.slice(0, loop.indexOf('for (const tk of s.tokens) {')) + loop.slice(walkEnd);
    const continues = loop.split('\n').filter((l) => /\bcontinue;/.test(l));
    expect(continues.length).toBeGreaterThanOrEqual(8);
    for (const l of continues) expect(l, l).toMatch(/dbg\(`drop /);
  });
});

describe('the glossary prompt is opt-in — it was the missing-words bug', () => {
  it('the parent only builds a whisper --prompt from the dictionary under QM_WHISPER_PROMPT=1', () => {
    // Replaying 75 s of a real run through base.en with identical settings:
    // no prompt 207 words / 17 segments; the one-word glossary the user's
    // dictionary produced, 150 words / 12 segments, a window of clear speech
    // transcribed as "The" and a repetition loop dropped whole. Any
    // initial_prompt cost base.en 20-28 % of the words, so it is off by default.
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms).toMatch(/const _terms = process\.env\.QM_WHISPER_PROMPT === '1'\n\s*\? \[/);
    expect(lms).toMatch(/this\._prompt = _terms\.length \? `Glossary of terms that may appear: /);
    expect(lms).toMatch(/if \(this\._prompt\) args\.push\('--prompt', this\._prompt\);/);
  });

  it('the sidecar says in its warmup line whether a prompt is in play', () => {
    const src = read('native', 'whisper-transcriber', 'transcribe.js');
    expect(src).toMatch(/prompt=\$\{promptArg \? `\$\{promptArg\.length\} chars` : 'off'\}/);
  });
});
