import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire as __cr } from 'module';
const { ships, shipsPattern } = __cr(import.meta.url)('./fixtures/shipped.js');

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const OB = read('onboarding.js');
const HTML = read('onboarding.html');
const CSS = read('css', 'overlay', '03-sidebar.css');

// ── The tour stopped pretending ─────────────────────────────────────────────
//
// Both demos were theatre. "Say this out loud: What is on my screen?" showed a
// static pill and advanced on ANY keypress, and the dictation screen typed a
// hardcoded quote on a setInterval. A first-run demo that fakes the microphone
// is worse than none: it tells the user their mic works when nothing on their
// machine was touched, so the first real dictation is where they find out.
//
// Both now record for real and show the user their own words back.

describe('the listener records and transcribes for real', () => {
  const fn = OB.slice(OB.indexOf('function createListener()'), OB.indexOf('/* The pill\'s bars.'));

  it('uses the microphone and the existing transcribe bridge — no new IPC', () => {
    expect(fn).toContain('navigator.mediaDevices.getUserMedia');
    expect(fn).toContain('new MediaRecorder(');
    expect(fn).toContain('API.transcribeAudio(await blob.arrayBuffer(), mime)');
    // That bridge is the one the overlay's voice input already uses.
    expect(read('preload.js')).toMatch(/transcribeAudio: \(audioBuffer, mimeType\)/);
  });

  it('releases the device on every exit path', () => {
    expect(fn).toMatch(/function release\(\)[\s\S]*?getTracks\(\)\.forEach\(t => t\.stop\(\)\)/);
    for (const caller of ['async start()', 'async stop()', 'cancel()']) {
      const body = fn.slice(fn.indexOf(caller));
      expect(body.slice(0, body.indexOf('\n    },')), caller).toContain('release()');
    }
  });

  it('distinguishes a denied mic from a missing one', () => {
    expect(fn).toContain("err.name === 'NotFoundError'");
    expect(fn).toMatch(/if \(!missing\) \{ try \{ API\.micPermissionDenied/);
  });

  it('plays the app\'s real dictation chime on start and stop', () => {
    expect(fn).toContain("window.QMSound.play('dictation', 'start')");
    expect(fn).toContain("window.QMSound.play('dictation', 'stop')");
  });

  it('both helper scripts are loaded before onboarding.js, and are packaged', () => {
    const iPhrase = HTML.indexOf('lib/phraseMatch.js');
    const iSound = HTML.indexOf('lib/uiSound.js');
    const iMain = HTML.indexOf('src="onboarding.js"');
    expect(iPhrase).toBeGreaterThan(-1);
    expect(iSound).toBeGreaterThan(-1);
    expect(iPhrase).toBeLessThan(iMain);
    expect(iSound).toBeLessThan(iMain);
    expect(shipsPattern('lib/**/*.js')).toBe(true);
  });
});

describe('the waveform moves with the user\'s actual voice', () => {
  it('onBars switches the CSS loop off and drives every bar from amplitude', () => {
    const fn = OB.slice(OB.indexOf('function _pillWave(s, onBars)'), OB.indexOf('function _pillCircle'));
    expect(fn).toContain("animation: onBars ? 'none' :");
    expect(fn).toMatch(/onBars\(\(level\) => \{/);
    expect(fn).toContain('scaleY(');
  });

  it('the meter converts real RMS, not a random walk', () => {
    const fn = OB.slice(OB.indexOf('function meter()'), OB.indexOf('return {', OB.indexOf('function meter()')));
    expect(fn).toContain('analyser.getByteTimeDomainData(buf)');
    expect(fn).toContain('Math.sqrt(sum / buf.length)');
  });
});

describe('the command practice is a mic test: "Say anything"', () => {
  // 2026-11-05: "remove the need to speak the words for command mode and
  // dictation. Just make it a test that I can pick up audio, so it could be,
  // like, say anything." It used to pass only on the set line (matchPhrase).
  // Anchor on the function: `cmdKeys`/`formatAccel` also appear in CmdPress
  // earlier in the file, which silently inverted this slice.
  const CMDAI = OB.slice(OB.indexOf('function CmdAI()'), OB.indexOf('function DictIntro()'));
  const fn = CMDAI.slice(CMDAI.indexOf('const SAY_LINE ='), CMDAI.indexOf('function panelChat()'));

  it('passes on anything said (words, or a voice on the meter), never on matching the line', () => {
    expect(fn).toContain('window.QMPhrase.heardSomething({ text: heard, peak: listener.peak })');
    expect(fn).toMatch(/if \(heardKind !== 'nothing'\)/);
    expect(fn).not.toContain('matchPhrase');
  });

  it('celebrates and advances when it heard them; offers a retry only on silence', () => {
    expect(fn).toContain("window.QMSound.notify('actionable')");
    expect(fn).toContain("window.QMSound.notify('failure')");
    expect(fn).toMatch(/say = 'good'[\s\S]*?setPhase\('w0'\)/);
    expect(fn).toContain("say = 'retry'");
    const say = CMDAI.slice(CMDAI.indexOf("if (phase === 'say') {"), CMDAI.indexOf('const playSummon'));
    expect(say).toContain("'Say anything'");
    expect(say).not.toContain('Say this out loud');
    expect(say).toContain('Need an idea? ');   // the line is an idea, not the test
    expect(say).toContain('Didn’t hear anything. Check your microphone and try again.');
  });

  it('the meter keeps the loudest moment of each take, for that test', () => {
    const listener = OB.slice(OB.indexOf('function createListener()'), OB.indexOf('async stop()', OB.indexOf('function createListener()')));
    expect(listener).toMatch(/if \(level > peak\) peak = level;/);
    expect(listener).toContain('get peak() { return peak; }');
    expect(listener).toMatch(/stream = s;\s*peak = 0;/);   // reset at every take's start
  });

  it('the command hotkey drives the recording as the real one does: held, double-tapped, tapped once', () => {
    // lib/voiceGesture.js through the page's practice router: the press starts
    // the take, the release (or, hands-free, the next press) ends it, and a
    // lone tap drops it. scripts/onboarding-practice-probe.js drives it.
    expect(fn).toMatch(/_cleanups\.push\(practice\.claim\('command', \{/);
    expect(fn).toMatch(/voice = 'held';\s*beginSay\(\);\s*return true;/);
    expect(fn).toMatch(/finish: \(\) => endSay\(\),/);
    expect(fn).toMatch(/tapAlone: dropSay,\s*cancel: dropSay,\s*busy: \(\) => say === 'listening',/);
  });

  it('nobody is trapped on a screen that needs working hardware', () => {
    const say = CMDAI.slice(CMDAI.indexOf("if (phase === 'say') {"), CMDAI.indexOf('const playSummon'));
    expect(say).toContain("ghostLink('Skip this step'");
    expect(say).toContain("heard ? `“${heard}”` : ''");   // their own words, echoed back
  });
});

describe('the dictation demo types what was actually said', () => {
  const fn = OB.slice(OB.indexOf('function DictDemo()'), OB.indexOf('/* ───────────────────────── Hotkeys'));

  it('no longer reveals the hardcoded quote', () => {
    // DICT_QUOTE survives only as an idea of something to read...
    expect(fn).toContain('DICT_QUOTE');
    expect(fn).toContain("'Need an idea? '");
    expect(fn).toContain("'Say anything'");
    expect(fn).not.toContain('Say this out loud');
    // ...and what gets typed out is the transcript.
    expect(fn).toContain('spoken = await listener.stop()');
    expect(fn).toContain('const words = spoken.split(/\\s+/)');
    expect(fn).not.toMatch(/typed = DICT_QUOTE/);
    expect(fn).not.toMatch(/words = DICT_QUOTE\.split/);
  });

  it('a mic test: words are typed out, a voice with no words still passes, only silence is a miss', () => {
    expect(fn).toContain('window.QMPhrase.heardSomething({ text: spoken, peak: listener.peak })');
    expect(fn).toMatch(/if \(got === 'nothing'\) \{ phase = 'empty'/);
    expect(fn).toMatch(/if \(got === 'sound'\) \{ spoken = ''; phase = 'heard'/);
    expect(fn).toContain("'QuickMind can hear you'");
  });

  it('handles hearing nothing, and offers a way out', () => {
    expect(fn).toContain("'Didn’t hear anything'");
    expect(fn).toContain("primaryBtn('Try again', () => { voice = 'hands-free'; startNow(); })");
    expect(fn).toContain("ghostLink('Skip this step', () => next()");
  });

  it('opened by a click it listens at once; opened by the key, that press is the start of the take', () => {
    expect(fn).toMatch(/const byKey = _openedByKey === 'dictation';\s*let phase = byKey \? 'ready' : 'recording';/);
    expect(fn).toMatch(/draw\(\);[\s\S]{0,300}if \(!byKey\) startNow\(\);/);
    expect(OB).toMatch(/if \(step\(\) === INTRO_STEP\[which\]\) \{ _openedByKey = which; next\(\); _openedByKey = null; \}\s*practice\.press\(which, t\);/);
  });
});

describe('the sidebar is sized by its longest label', () => {
  it('is content-driven with a clamp rather than a flat number', () => {
    const rule = CSS.slice(CSS.indexOf('.sidebar{'), CSS.indexOf('}', CSS.indexOf('.sidebar{')));
    expect(rule).toContain('width:max-content;');
    expect(rule).toMatch(/min-width:\d+px;/);
    expect(rule).toMatch(/max-width:\d+px;/);
    expect(rule).not.toContain('width:270px');
  });

  it('the search field takes the width instead of setting it', () => {
    const rule = CSS.slice(CSS.indexOf('.sidebar-search-input{'), CSS.indexOf('}', CSS.indexOf('.sidebar-search-input{')));
    expect(rule).toContain('width:0;');
  });

  it('collapsing still collapses — the clamp is released with the width', () => {
    const rule = CSS.slice(CSS.indexOf('.sidebar.collapsed{'), CSS.indexOf('}', CSS.indexOf('.sidebar.collapsed{')));
    expect(rule).toContain('width:56px');
    expect(rule).toContain('min-width:56px');
    expect(rule).toContain('max-width:56px');
  });
});
