import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const { EchoGate, ECHO_R, LOCK_Z, _internal } = require_(path.resolve(DESKTOP, 'lib', 'echoGate.js'));

/**
 * MIC BLEED — the mic hears the speakers.
 *
 * Recording a podcast through speakers, every "Me" line was the podcast: the
 * mic whisper channel transcribed the far end, the live view showed it as the
 * user, and the saved transcript called it "Speaker 1". The stop-time text
 * dedup caught 4 of 7 — the other 3 had no far-end twin because the far-end
 * channel had dropped its own copy (low confidence, overlap filter). So the
 * decision is made on the AUDIO now: both PCM feeds pass through the main
 * process, and when the mic is hearing the speakers its loudness curve is a
 * delayed copy of the far end's. echoGate.js keeps a syllable-rate envelope per
 * channel, measures the lag between the two capture clocks from the recording
 * (and whether that lag stands out from chance at all — the "lock"), and
 * scores each mic segment by the correlation of the two curves over its span.
 * Correlation is level-free, so there is no loudness number per setup; the
 * lock is a significance, not a similarity, so there is no per-room one either.
 * Headphones: no lock, nothing is touched. Speakers: bleed tracks the far end;
 * the user's own voice pulls the mic curve away from it.
 *
 * The audio here is synthetic (seeded, syllable-like bursts of noise) so the
 * geometry is known exactly: delays, gains, which side is speaking when.
 */

const SR = 16000;
const rng = (seed) => { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; };

// Speech-like: bursts of noise with a syllable envelope (80–380 ms on, 30–280 ms
// off), the odd longer pause, varying loudness.
function speechLike(sec, seed) {
  const r = rng(seed);
  const n = Math.round(sec * SR);
  const out = new Float32Array(n);
  let i = 0;
  while (i < n) {
    const on = Math.round((0.08 + r() * 0.3) * SR);
    const off = Math.round(((r() < 0.1 ? 0.5 + r() * 0.5 : 0.03 + r() * 0.25)) * SR);
    const amp = 0.2 + r() * 0.6;
    for (let k = 0; k < on && i < n; k++, i++) out[i] = amp * Math.sin((Math.PI * k) / on) * (r() * 2 - 1);
    i += off;
  }
  return out;
}

// What a mic hears of a signal played through speakers: delayed, quieter, duller
// (one-pole low-pass), over the room's noise floor.
function throughRoom(x, delaySec, gain, seed, { lowpass = 0.7, noise = 0.003 } = {}) {
  const r = rng(seed);
  const d = Math.round(delaySec * SR);
  const out = new Float32Array(x.length);
  let lp = 0;
  for (let i = 0; i < x.length; i++) {
    const src = i - d >= 0 && i - d < x.length ? x[i - d] : 0;
    lp = lowpass * lp + (1 - lowpass) * src;
    out[i] = gain * lp + noise * (r() * 2 - 1);
  }
  return out;
}

const mix = (...xs) => { const out = new Float32Array(xs[0].length); for (const x of xs) for (let i = 0; i < out.length; i++) out[i] += x[i]; return out; };
const dither = (sec, seed, amp = 0.0005) => { const r = rng(seed); const out = new Float32Array(Math.round(sec * SR)); for (let i = 0; i < out.length; i++) out[i] = amp * (r() * 2 - 1); return out; };

function toPcm(x) {
  const b = Buffer.alloc(x.length * 2);
  for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767))), i * 2);
  return b;
}
// Feed like the renderer does: 2730-byte chunks (≈85 ms), or any other size.
function feed(gate, channel, x, chunkBytes = 2730, upToSec = Infinity) {
  const pcm = toPcm(x).subarray(0, Math.min(x.length, Math.round(upToSec * SR)) * 2);
  for (let o = 0; o < pcm.length; o += chunkBytes) gate.feed(channel, pcm.subarray(o, Math.min(pcm.length, o + chunkBytes)));
}

// Silence one side of a recording over [fromSec, toSec): the far end drops to a
// digital floor, the user simply is not there.
const quiet = (x, fromSec, toSec, floor = 0) => { const r = rng(99); for (let i = fromSec * SR; i < Math.min(x.length, toSec * SR); i++) x[i] = floor * (r() * 2 - 1); return x; };

describe('echo gate — the mic hearing the speakers is not the user', () => {
  it('far-end speech heard through the speakers is echo, at the measured lag, once the lag is locked', () => {
    const far = speechLike(30, 1);
    // The system-audio capture started 0.7 s after the mic's: the same sound sits
    // 0.7 s later on the mic clock, at under half the level, through the room.
    const mic = throughRoom(far, 0.7, 0.45, 11);
    const g = new EchoGate();
    feed(g, 'mic', mic); feed(g, 'far', far);
    const v = g.score(14, 20);
    expect(v.ready).toBe(true);
    expect(v.echo).toBe(true);
    expect(v.r).toBeGreaterThan(0.75);
    expect(Math.abs(v.lagSec - 0.7)).toBeLessThanOrEqual(0.04);
    const lag = g.lag();
    expect(lag.locked).toBe(true);
    expect(lag.z).toBeGreaterThanOrEqual(LOCK_Z);
  });

  it('headphones: an unrelated far end never locks, so nothing is ever dropped', () => {
    // Two different voices, no coupling: the best lag is a chance alignment,
    // and its peak must not stand out from the other 500 lags.
    const far = speechLike(30, 3);
    const mic = speechLike(30, 4);
    const g = new EchoGate();
    feed(g, 'mic', mic); feed(g, 'far', far);
    const v = g.score(14, 20);
    expect(v.ready).toBe(false);
    expect(v.hold).toBe(false);
    expect(v.echo).toBe(false);
    expect(v.reason).toBe('no-lock');
    const lag = g.lag();
    expect(!lag || !lag.locked).toBe(true);
    if (lag) expect(lag.z).toBeLessThan(LOCK_Z);
  });

  it("the user's own voice while the far end is quiet is kept — a digital floor has nothing to lock on", () => {
    const mic = speechLike(30, 2);
    const far = dither(30, 12);
    const g = new EchoGate();
    feed(g, 'mic', mic); feed(g, 'far', far);
    const v = g.score(14, 20);
    expect(v.ready).toBe(false);
    expect(v.echo).toBe(false);
    expect(v.reason).toBe('no-lock');
  });

  it("the user talking over the far end is kept — their voice pulls the mic curve away from the far end's", () => {
    // The far end talks throughout; the user is silent for 16 s (the lag locks
    // on that bleed), then talks over them. Both are on the mic at once.
    const far = speechLike(30, 5);
    const user = quiet(speechLike(30, 6), 0, 16);
    const mic = mix(throughRoom(far, 0.7, 0.35, 13), user);
    const g = new EchoGate();
    feed(g, 'mic', mic); feed(g, 'far', far);
    const bleed = g.score(8, 14);
    expect(bleed.echo).toBe(true);
    expect(g.lag().locked).toBe(true);
    const v = g.score(18, 26);
    expect(v.ready).toBe(true);
    expect(v.echo).toBe(false);
    expect(v.r).toBeLessThan(ECHO_R);
  });

  it("the lock is measured on the far end's speech, so the user taking half the turns does not lose it", () => {
    // 6 s turns, alternating: user 3 s (far end quiet), far end 3 s (bleed on
    // the mic). Over the whole window the mic follows the far end only half the
    // time — which used to pull a window-wide correlation under the threshold
    // and leave the gate inert in any real conversation.
    const far = speechLike(60, 7), user = speechLike(60, 8);
    for (let t = 0; t < 60; t += 6) { quiet(far, t, t + 3, 0.0005); quiet(user, t + 3, t + 6); }
    const mic = mix(throughRoom(far, 0.7, 0.35, 14), user);
    const g = new EchoGate();
    feed(g, 'mic', mic); feed(g, 'far', far);
    g.score(30, 36);   // any score runs the scan
    const lag = g.lag();
    expect(lag.locked).toBe(true);
    expect(Math.abs(lag.lagSec - 0.7)).toBeLessThanOrEqual(0.04);
    const theirs = g.score(33.5, 35.5);   // a far-end turn on the mic: bleed
    expect(theirs.echo).toBe(true);
    const mine = g.score(30.5, 32.5);     // the user's own turn: kept
    expect(mine.ready).toBe(true);
    expect(mine.echo).toBe(false);
  });

  it('a span whose far-end audio has not arrived yet is HELD, and decided once it has', () => {
    const far = speechLike(30, 9);
    const mic = throughRoom(far, 0.7, 0.45, 15);
    const g = new EchoGate();
    feed(g, 'mic', mic);
    feed(g, 'far', far, 2730, 24);          // the far end is 24 s in; the mic is at 30
    const v1 = g.score(24, 29);
    expect(v1.ready).toBe(false);
    expect(v1.hold).toBe(true);             // undecided is NOT a drop — and worth a short wait
    expect(v1.reason).toBe('far-behind');
    expect(v1.needFarSec).toBeGreaterThan(24);
    g.feed('far', toPcm(far).subarray(24 * SR * 2));   // the rest lands
    const v2 = g.score(24, 29);
    expect(v2.ready).toBe(true);
    expect(v2.echo).toBe(true);
  });

  it('a far-end capture that started FIRST gives a negative lag and is still echo', () => {
    const src = speechLike(30, 16);
    const far = throughRoom(src, 0.5, 1, 26, { lowpass: 0, noise: 0 });   // far clock 0.5 s behind the sound
    const mic = throughRoom(src, 0, 0.4, 17);
    const g = new EchoGate();
    feed(g, 'mic', mic); feed(g, 'far', far);
    const v = g.score(14, 20);
    expect(v.ready).toBe(true);
    expect(v.echo).toBe(true);
    expect(Math.abs(v.lagSec + 0.5)).toBeLessThanOrEqual(0.04);
  });

  it('bleed is caught at a whisper of a level — the decision is level-free', () => {
    const far = speechLike(30, 18);
    const mic = throughRoom(far, 0.7, 0.05, 19);   // −26 dB: the speakers barely audible
    const g = new EchoGate();
    feed(g, 'mic', mic); feed(g, 'far', far);
    const v = g.score(14, 20);
    expect(v.ready).toBe(true);
    expect(v.echo).toBe(true);
  });

  it('a span too short to correlate is not decided', () => {
    const far = speechLike(30, 7);
    const g = new EchoGate();
    feed(g, 'mic', throughRoom(far, 0.7, 0.45, 18)); feed(g, 'far', far);
    const v = g.score(2, 2.3);
    expect(v.ready).toBe(false);
    expect(v.hold).toBe(false);
    expect(v.echo).toBe(false);
    expect(v.reason).toBe('short');
  });

  it('the envelope does not depend on chunk boundaries (odd sizes split a sample)', () => {
    const x = speechLike(6, 8);
    const a = new EchoGate(), b = new EchoGate();
    feed(a, 'mic', x, 2730); feed(b, 'mic', x, 1001);
    expect(a.coverage('mic')).toBeCloseTo(b.coverage('mic'), 6);
    expect(a.coverage('mic')).toBeCloseTo(6, 1);
    const ea = a._ch.mic.env.subarray(0, a._ch.mic.n), eb = b._ch.mic.env.subarray(0, b._ch.mic.n);
    expect(Array.from(ea)).toEqual(Array.from(eb));
  });

  it('pearson: identical → 1, inverted → −1, flat side → 0', () => {
    const { pearson } = _internal;
    const x = Float32Array.from([1, 3, 2, 5, 4, 6]);
    const neg = x.map((v) => -v);
    const flat = new Float32Array(6).fill(2);
    expect(pearson(x, 0, 6, x, 0)).toBeCloseTo(1, 6);
    expect(pearson(x, 0, 6, neg, 0)).toBeCloseTo(-1, 6);
    expect(pearson(x, 0, 6, flat, 0)).toBe(0);
  });
});

// ── THE NATIVE ENGINE'S ENVELOPES ARE THE SAME ENVELOPE ─────────────────────
//
// On macOS 26 the Apple engine self-captures both channels and hands Node only
// text, so this gate had NOTHING to score there: a YouTube video through the
// speakers came out twice, once as "others" and once, garbled, as "Me". The
// helper now measures the per-frame log-energy itself (Envelope.swift) and
// streams it; feedEnvelope() must land those frames on the same curve feed()
// builds from PCM, or the thresholds measured for one path mean nothing on
// the other.
const FRAME = Math.round(SR * 0.02);
// What Envelope.swift computes from a raw capture buffer: 0.5·ln(mean square +
// EPS2) per 20 ms frame, samples in [-1, 1].
function envelopeOf(x) {
  const out = [];
  for (let i = 0; i + FRAME <= x.length; i += FRAME) {
    let ss = 0;
    for (let k = 0; k < FRAME; k++) ss += x[i + k] * x[i + k];
    out.push(Math.round(0.5 * Math.log(ss / FRAME + 1e-8) * 1000) / 1000);
  }
  return out;
}
// …in half-second batches, each stamped with the process-clock time of its
// first frame, starting at the channel's own capture start.
function feedEnv(gate, channel, x, startSec = 0, batch = 25) {
  const e = envelopeOf(x);
  for (let o = 0; o < e.length; o += batch) gate.feedEnvelope(channel, startSec + o * 0.02, e.slice(o, o + batch));
}

describe('echo gate — envelopes measured by the capture process (the native engine)', () => {
  it('the same recording gives the same lock and the same verdict, fed as PCM or as envelopes', () => {
    const far = speechLike(30, 1);
    const mic = throughRoom(far, 0.7, 0.45, 11);
    const pcm = new EchoGate(); feed(pcm, 'mic', mic); feed(pcm, 'far', far);
    const env = new EchoGate(); feedEnv(env, 'mic', mic); feedEnv(env, 'far', far);
    const a = pcm.score(14, 20), b = env.score(14, 20);
    expect(b.ready).toBe(true);
    expect(b.echo).toBe(true);
    expect(Math.abs(a.r - b.r)).toBeLessThan(0.03);
    expect(Math.abs(a.lagSec - b.lagSec)).toBeLessThanOrEqual(0.02);
    expect(env.lag().locked).toBe(true);
    expect(Math.abs(env.coverage('far') - pcm.coverage('far'))).toBeLessThanOrEqual(0.02);
  });

  it('a channel whose capture started later is padded to the process clock, so its frames index by time', () => {
    // The system-audio capture came up 0.7 s after the mic's. On the process
    // clock the far end's audio begins at 0.7; the mic hears it at 0.7 too (no
    // room delay here) — so once the far envelope is padded, the lag is ~0.
    const far = speechLike(30, 1);
    const mic = throughRoom(far, 0.7, 0.45, 11);
    const g = new EchoGate();
    feedEnv(g, 'mic', mic, 0);
    feedEnv(g, 'far', far, 0.7);
    expect(Math.abs(g.coverage('far') - (0.7 + 30))).toBeLessThanOrEqual(0.03);
    const v = g.score(14, 20);
    expect(v.ready).toBe(true);
    expect(v.echo).toBe(true);
    expect(Math.abs(v.lagSec)).toBeLessThanOrEqual(0.04);
  });

  it('a resent or overlapping batch does not double the timeline', () => {
    const g = new EchoGate();
    const x = speechLike(2, 5);
    feedEnv(g, 'mic', x, 0);
    const once = g.coverage('mic');
    feedEnv(g, 'mic', x, 0);            // the whole thing again
    expect(g.coverage('mic')).toBe(once);
    g.feedEnvelope('mic', 1.5, envelopeOf(x).slice(75, 100));   // straddles the end: only the new frames land
    expect(g.coverage('mic')).toBe(once);
    g.feedEnvelope('mic', 2.0, [-3, -3, -3]);
    expect(Math.abs(g.coverage('mic') - 2.06)).toBeLessThan(1e-9);
    // Garbage is the floor, never NaN in the curve.
    g.feedEnvelope('mic', 2.06, [NaN, 'x', null]);
    expect(Math.abs(g.coverage('mic') - 2.12)).toBeLessThan(1e-9);
  });

  it('headphones through the envelope path never lock either', () => {
    const g = new EchoGate();
    feedEnv(g, 'mic', speechLike(30, 4)); feedEnv(g, 'far', speechLike(30, 3));
    expect(g.score(14, 20).reason).toBe('no-lock');
  });

  it('the helper and the gate agree on the frame, the floor and the batch', () => {
    const swift = read('native', 'mac-transcriber', 'Sources', 'QuickMindTranscriber', 'Envelope.swift');
    expect(swift).toMatch(/static let frameSec = 0\.02/);
    expect(swift).toMatch(/static let eps2 = 1e-8/);
    expect(swift).toMatch(/0\.5 \* log\(sumSq \/ Double\(count\) \+ Self\.eps2\)/);
    expect(swift).toMatch(/"type": "env", "channel": channel, "t0": t0, "e": e/);
    // Off the capture thread: JSON + a blocking stdout write in an audio callback is not acceptable.
    expect(swift).toMatch(/queue\.async \{ emit\(/);
    const gate = read('lib', 'echoGate.js');
    expect(gate).toMatch(/const FRAME_SEC = 0\.02;/);
    expect(gate).toMatch(/const EPS2 = 1e-8;/);
    // Both channels are metered, on the RAW buffers, and flushed at stop.
    const main = read('native', 'mac-transcriber', 'Sources', 'QuickMindTranscriber', 'Main.swift');
    expect(main).toMatch(/let micMeter = EnvelopeMeter\(channel: "mic"\)/);
    expect(main).toMatch(/let farMeter = EnvelopeMeter\(channel: "far"\)/);
    expect(main).toMatch(/try mic\.start\(feeding: me, meter: micMeter\)/);
    expect(main).toMatch(/try await s\.start\(feeding: o, dump: dump, meter: farMeter\)/);
    expect(main).toMatch(/micMeter\.flush\(\)\s*\n\s*farMeter\.flush\(\)/);
    const sources = read('native', 'mac-transcriber', 'Sources', 'QuickMindTranscriber', 'AudioSources.swift');
    expect(sources).toMatch(/meter\?\.append\(buffer\)\s*\n\s*guard let target = channel\.targetFormat/);
    expect(sources).toMatch(/dump\?\.append\(pcm\)\s*\n\s*meter\?\.append\(pcm\)/);
  });

  it('the parent feeds env messages to the gate, and a dropped final takes its live partial off the screen', () => {
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms).toMatch(/else if \(msg\.type === 'env'\) \{/);
    expect(lms).toMatch(/if \(!this\._echoGate\) this\._echoGate = new EchoGate\(\);\s*\n\s*this\._echoGate\.feedEnvelope\(msg\.channel === 'mic' \? 'mic' : 'far', Number\(msg\.t0\), msg\.e\);/);
    expect(lms).toMatch(/if \(msg\.channel !== 'mic' && this\._meHold\.length\) this\._drainMeHold\(false\);/);
    // The native engine streams partials before the final; a dropped final
    // must remove the "Me" line those partials already put on screen.
    const drop = lms.slice(lms.indexOf('_settleMe(seg, v, echo = v.echo) {'), lms.indexOf('// Kept lines log their score too'));
    expect(drop).toMatch(/this\._onRelabel\(\{ removes: \[String\(seg\.start\)\] \}\)/);
  });
});

// ── THE TWO CHANNELS MUST KEEP ONE CLOCK ────────────────────────────────────
//
// Found from the log, not from a test: the same sentence at 00:29 on the mic
// and 00:33 on the far end, then 00:50 vs 00:56, then 01:19 vs 01:30. The mic
// channel's clock ran 13% slow because every buffer went through a FRESH
// sample-rate converter, which emits fewer frames than the ratio and keeps
// the rest for a next call that never came. The analyzer's timeline is its
// sample count, so lost samples are lost time — and every rule that lines the
// channels up by time (this gate's per-segment score, the stop-time dedup's
// 4 s window) drifted with it. With the gate scoring the wrong stretch of
// far-end audio, bleed measured r=0.43–0.51 against a 0.65 threshold.
describe('native engine — one sample-rate converter per capture, for its whole life', () => {
  const ct = read('native', 'mac-transcriber', 'Sources', 'QuickMindTranscriber', 'ChannelTranscriber.swift');
  const sources = read('native', 'mac-transcriber', 'Sources', 'QuickMindTranscriber', 'AudioSources.swift');

  it('the converter is an object with state, rebuilt only when the source format changes', () => {
    expect(ct).toMatch(/final class FormatConverter \{/);
    expect(ct).toMatch(/if converter == nil \|\| sourceFormat != buffer\.format \{\s*\n\s*sourceFormat = buffer\.format\s*\n\s*converter = AVAudioConverter\(from: buffer\.format, to: target\)/);
    // No free function that builds one per call.
    expect(ct).not.toMatch(/^func convert\(/m);
    expect(ct.match(/AVAudioConverter\(from:/g)).toHaveLength(1);
  });

  it('both captures own one and convert through it', () => {
    expect(sources).toMatch(/final class MicCapture \{[\s\S]*?private let converter = FormatConverter\(\)/);
    expect(sources).toMatch(/final class SystemAudioCapture[\s\S]*?private let converter = FormatConverter\(\)/);
    expect(sources.match(/converter\.convert\(/g)).toHaveLength(2);
    expect(sources).not.toMatch(/[^.]\bconvert\(buffer, to: target\)/);
    expect(sources).not.toMatch(/[^.]\bconvert\(pcm, to: target\)/);
  });

  it('stop prints a clock receipt, and shouts when the channels disagree', () => {
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms).toMatch(/\[localMeeting\] clocks at stop — wall/);
    expect(lms).toMatch(/the channels DISAGREE by/);
  });
});

describe('echo gate — wiring (source pins)', () => {
  const lms = read('lib', 'localMeetingStream.js');

  it('every whisper mic final goes through the gate before it is stored or shown', () => {
    expect(lms).toMatch(/require\('\.\/echoGate'\)/);
    expect(lms).toMatch(/if \(isFinal && seg\.speaker === 'Me' && this\._echoGate\) this\._gateMe\(seg\);/);
    // The gate sees the same bytes the children do — fed in _feed, both channels.
    expect(lms).toMatch(/this\._echoGate\.feed\(speaker === 'Me' \? 'mic' : 'far', chunk\)/);
    // A far-end chunk is what can settle a held mic line.
    expect(lms).toMatch(/if \(speaker === 'others' && this\._meHold\.length\) this\._drainMeHold\(false\)/);
  });

  it('held mic lines are settled at stop BEFORE the snapshot the text dedup and diarizer see', () => {
    const drain = lms.indexOf('this._drainMeHold(true);');
    const snapshot = lms.indexOf('let segments = this._segments.slice()');
    const dedupe = lms.indexOf("segments = this._step('echo dedupe', () => _dedupeEcho(segments), segments);");
    expect(drain).toBeGreaterThan(0);
    expect(drain).toBeLessThan(snapshot);
    expect(snapshot).toBeLessThan(dedupe);
  });

  it('an undecided verdict is kept, never dropped, and every drop leaves a receipt', () => {
    expect(lms).toMatch(/if \(echo\) \{\s*\n\s*console\.log\(`\[localMeeting\] echo gate dropped Me @/);
    expect(lms).toMatch(/echo gate: the mic hears the far end \(lag=/);
  });

  it('the first lock sweeps the Me lines already committed and takes back the bleed — live view included', () => {
    // The lock needs a stretch of both feeds; the bleed that landed before it is
    // re-scored, dropped from the transcript, and removed from the screen by key.
    expect(lms).toMatch(/_onEchoLock\(\)/);
    expect(lms).toMatch(/echo gate took back Me @/);
    expect(lms).toMatch(/this\._onRelabel\(\{ removes \}\)/);
    // A held line is settled at the latest by the hold deadline — never parked forever.
    expect(lms).toMatch(/ECHO_HOLD_MS = 2000/);
  });
});

describe('"<|endoftext|>" is text the model wrote, not a token that leaked', () => {
  const src = read('native', 'whisper-transcriber', 'transcribe.js');
  const re = new Function(`return ${src.match(/const CONTROL_TOKEN_RE = (\/.*\/g);/)[1]}`)();
  const strip = (t) => String(t || '').replace(re, ' ').replace(/\s+/g, ' ').trim();

  it('is stripped from segment text, and a segment that was only that becomes empty (→ dropped)', () => {
    expect(src).toMatch(/let text = stripControlTokens\(/);
    expect(strip('waiting on you.<|endoftext|>')).toBe('waiting on you.');
    expect(strip('<|endoftext|>')).toBe('');
    expect(strip(' <|endoftext|> ')).toBe('');
    expect(strip('a <|nospeech|> b')).toBe('a b');
    expect(strip('5 <| 3 is not a token')).toBe('5 <| 3 is not a token');
  });

  it('is skipped in the per-word list even though it arrives as several tokens', () => {
    const line = src.match(/inCtl = !\(w\.includes\('\|>'\) && w\.lastIndexOf\('\|>'\) > w\.indexOf\('<\|'\)\);/);
    expect(line).not.toBeNull();
    const step = new Function('w', `let inCtl = false; ${line[0]} return inCtl;`);
    // "<|", "end", "of", "text", "|>" — open stays open, close closes.
    expect(step('<|')).toBe(true);
    expect(step('|>')).toBe(false);
    expect(step('<|endoftext|>')).toBe(false);   // one piece: skipped, not opened
    // The walk itself: a run in the middle of real words is dropped whole.
    const walk = (tokens) => {
      const out = []; let inCtl = false;
      for (const w of tokens) {
        if (inCtl || w.includes('<|')) { inCtl = !(w.includes('|>') && w.lastIndexOf('|>') > w.indexOf('<|')); continue; }
        out.push(w);
      }
      return out;
    };
    expect(walk(['waiting', 'on', 'you.', '<|', 'end', 'of', 'text', '|>'])).toEqual(['waiting', 'on', 'you.']);
    expect(walk(['<|', 'end', 'of', 'text', '|>', 'Hello'])).toEqual(['Hello']);
    expect(src).toMatch(/let inCtl = false;/);
  });
});
