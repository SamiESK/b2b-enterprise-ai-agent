import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * THE MAC PAUSE STARTED MUSIC. macOS has no public "pause whatever is playing",
 * so QuickMind presses the play/pause key, which is a TOGGLE sent to the app
 * macOS calls "now playing". It was pressed on every dictation and command,
 * playing or not: with nothing playing it STARTED the user's last paused track
 * or video for the length of the dictation, and the "resume" stopped it again.
 *
 * Then, on macOS 26, the key did not reach Spotify at all ("paused" in the log,
 * music playing on). Now nothing is toggled that can be told: Spotify and Music
 * by their own player state, the rest by the system's media PAUSE command, the
 * key only as a last resort; and only what CoreAudio says is playing. (Windows
 * was always fine: its media sessions take explicit pause and play.)
 */

const require_ = createRequire(import.meta.url);
const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const M = require_(path.join(DESKTOP, 'lib', 'mediaPause.js'));

describe('what counts as media playing', () => {
  const self = M.selfPrefixes('com.quickmind.app');

  it('browsers (their sound is in a helper process) and players', () => {
    for (const id of [
      'com.spotify.client', 'com.apple.Music', 'com.apple.WebKit.GPU', 'com.apple.Safari',
      'com.google.Chrome.helper', 'org.mozilla.firefox', 'com.microsoft.edgemac.helper',
      'com.brave.Browser.helper', 'company.thebrowser.Browser.helper', 'org.videolan.vlc',
      'com.colliderli.iina', 'com.apple.podcasts', 'com.apple.TV', 'com.example.music',
    ]) expect(M.isMediaApp(id, self), id).toBe(true);
  });

  it('never calls, the system, or QuickMind itself (its own sounds and helpers)', () => {
    for (const id of [
      'us.zoom.xos', 'com.microsoft.teams2', 'com.apple.FaceTime', 'com.tinyspeck.slackmacgap',
      'com.hnc.Discord', 'com.apple.coreaudiod', 'com.quickmind.app', 'com.quickmind.app.helper',
      'com.quickmind.app.helper.Renderer', 'com.github.Electron.helper', 'com.example.calculator', '',
    ]) expect(M.isMediaApp(id, self), id || '(empty)').toBe(false);
  });

  it('"cannot tell" is not "nothing playing"; the list is the media apps, once each', () => {
    expect(M.playingMedia(null, self)).toBe(null);
    expect(M.playingMedia([], self)).toEqual([]);
    expect(M.playingMedia(['com.quickmind.app.helper', 'us.zoom.xos'], self)).toEqual([]);
    expect(M.playingMedia(['com.spotify.client', 'com.spotify.client', 'com.google.Chrome.helper', 'us.zoom.xos'], self))
      .toEqual(['com.spotify.client', 'com.google.chrome.helper']);
  });

  it('what the key started: media playing after that was not before', () => {
    expect(M.newlyPlaying(['com.google.chrome.helper'], ['com.google.chrome.helper', 'com.spotify.client'])).toEqual(['com.spotify.client']);
    expect(M.newlyPlaying(['com.spotify.client'], [])).toEqual([]);   // paused it: nothing new
    expect(M.newlyPlaying(['com.spotify.client'], ['com.spotify.client'])).toEqual([]);
  });
});

describe('who is told, and how', () => {
  it('Spotify and Music are told by their own state; everything else gets the media command', () => {
    expect(M.splitPlaying(['com.spotify.client', 'com.google.chrome.helper']))
      .toEqual({ scripted: ['com.spotify.client'], others: ['com.google.chrome.helper'] });
    expect(M.splitPlaying(['com.apple.music'])).toEqual({ scripted: ['com.apple.Music'], others: [] });
    expect(M.splitPlaying([])).toEqual({ scripted: [], others: [] });
    // No CoreAudio (macOS 13): only the players that answer for themselves.
    expect(M.splitPlaying(null)).toEqual({ scripted: ['com.spotify.client', 'com.apple.Music'], others: [] });
  });

  it('still playing: the targets CoreAudio still hears, or "cannot tell"', () => {
    expect(M.stillPlaying(['com.google.chrome.helper'], ['com.google.chrome.helper', 'com.spotify.client'])).toEqual(['com.google.chrome.helper']);
    expect(M.stillPlaying(['com.google.chrome.helper'], [])).toEqual([]);
    expect(M.stillPlaying(['com.google.chrome.helper'], null)).toBe(null);
  });
});

describe('the wiring', () => {
  const PILL = read('ipc', 'pill.js');
  const MIC = read('lib', 'macMic.js');
  const fn = PILL.slice(PILL.indexOf('async function _pauseMacOS() {'), PILL.indexOf('function _resumeMacOS() {'));

  it('looks before it touches anything: nothing playing leaves audio alone', () => {
    expect(fn).toContain('const before = _macPlayingMedia();');
    expect(fn).toMatch(/if \(before && !before\.length\) \{\s+console\.log\('\[media\] macOS: nothing playing'\);\s+return false;/);
  });

  it('1. Spotify and Music are told: pause only if playing, and the log says which', () => {
    const script = PILL.slice(PILL.indexOf("_macJxaPlayerScript = p.join(dir, 'media-player.js');"));
    expect(script).toContain('if (!app.running()) return "idle"');
    expect(script).toContain('if (app.playerState() !== "playing") return "idle"');
    expect(script).toContain('app.pause()');
    expect(fn).toMatch(/if \(out === 'paused'\) \{\s+undo\.push\(\{ via: 'script', app: appId \}\);/);
    // Refused Automation says where to allow it, rather than failing quietly.
    expect(fn).toContain('Privacy & Security → Automation');
  });

  it('2. browsers have their playing videos paused in the page, and are then done', () => {
    const at = fn.indexOf("const r = await B.run(name, 'pause');");
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(fn.indexOf("const sent = await _macRemote('pause');"));
    expect(fn).toMatch(/if \(r\.kind === 'done'\) \{\s+undo\.push\(\{ via: 'browser', app: name \}\);/);
    // A browser it paused never also gets the media command (which goes to
    // "now playing", and could be someone else).
    expect(fn).toContain('const rest = others.filter((id) => !paused.has(B.browserFor(id)));');
    // The switch it needs is named, once a session, when it is off.
    expect(fn).toContain('Turn on "Allow JavaScript from Apple Events" (Chrome: View ▸ Developer; Safari: Settings ▸ Developer)');
  });

  it('3. the rest get the media PAUSE command (not a toggle), confirmed by CoreAudio', () => {
    const remote = PILL.slice(PILL.indexOf("_macJxaRemoteScript = p.join(dir, 'media-remote.js');"));
    // void, not "bool": a type the bridge may not take would throw, and every
    // pause fell through to the dead key.
    expect(remote).toContain('ObjC.bindFunction("MRMediaRemoteSendCommand", ["void", ["int", "id"]])');
    expect(remote).toContain('$.MRMediaRemoteSendCommand(argv[0] === "play" ? 0 : 1, null)');
    expect(remote).toContain('return "unavailable: " + e.message');
    expect(fn).toContain("const sent = await _macRemote('pause');");
    expect(fn).toContain('let still = M.stillPlaying(rest, _macPlayingMedia());');
    expect(fn).toMatch(/undo\.push\(\{ via: 'remote' \}\);/);
  });

  it('4. the play/pause key only when there is no media command, undone if it started something', () => {
    const keyAt = fn.indexOf('await _macKeyToggle()');
    expect(keyAt).toBeGreaterThan(fn.indexOf("if (sent === 'sent') {"));
    expect(fn.slice(fn.indexOf("if (sent === 'sent') {"), keyAt)).toContain('} else {');
    expect(fn).toMatch(/if \(started\.length\) \{[\s\S]{0,160}await _macKeyToggle\(\);/);
  });

  it('only what was paused is resumed, the way it was paused', () => {
    const res = PILL.slice(PILL.indexOf('function _resumeMacOS() {'), PILL.indexOf('// ── Windows: GSMTC'));
    expect(res).toContain("if (u.via === 'script') _macScriptPlay(u.app)");
    expect(res).toContain("require('../lib/browserMediaMac').run(u.app, 'play')");
    expect(res).toContain("else if (u.via === 'remote') _macRemote('play')");
    expect(res).toContain("else if (u.via === 'key') _macKeyToggle()");
    expect(fn).toMatch(/_macUndo = undo;\s+return undo\.length > 0;/);
  });

  it('one pause at a time: two in flight pressed play/pause twice', () => {
    expect(PILL).toMatch(/if \(_mediaPausedByUs \|\| _pauseInFlight\) return;/);
    expect(PILL).toMatch(/\} finally \{\s+_pauseInFlight = false;\s+\}/);
  });

  it('CoreAudio says who is playing: the same per-process read that finds who is recording', () => {
    expect(MIC).toContain("const kAudioProcessPropertyIsRunningOutput          = 0x7069726F; // 'piro'");
    expect(MIC).toContain('return _appsRunning(kAudioProcessPropertyIsRunningOutput);');
    expect(MIC).toContain('return _appsRunning(kAudioProcessPropertyIsRunningInput);');
    expect(MIC).toContain('module.exports = { getActiveMicApps, getActiveOutputApps, isInputInUse, getDefaultOutput };');
    // Off a Mac there is nothing to read: "cannot tell", never "nothing playing".
    expect(require_(path.join(DESKTOP, 'lib', 'macMic.js')).getActiveOutputApps()).toBe(null);
  });
});

/**
 * AIRPODS CAME BACK IN PHONE QUALITY. With their mic open, AirPods run in the
 * headset (call) profile: mono, 8 to 24 kHz. They switch back to music only
 * once the mic is let go, and the switch takes a second or so with the sound
 * cut. Music resumed 400 ms after the mic let go played in phone quality, cut
 * out, then came back clear. The AirPods mic stays (the user's choice); the
 * music now waits for the switch.
 */
describe('AirPods: the music waits until they are back at full quality', () => {
  const AIRPODS = (rate) => ({ name: 'AirPods Pro', rate, bluetooth: true });
  const SPEAKERS = { name: 'MacBook Pro Speakers', rate: 48000, bluetooth: false };
  const clock = () => {
    let t = 0;
    const waits = [];
    return { now: () => t, wait: async (ms) => { waits.push(ms); t += ms; }, waits };
  };
  const reads = (...outs) => {
    const fn = () => { fn.count++; return outs[Math.min(fn.count - 1, outs.length - 1)]; };
    fn.count = 0;
    return fn;
  };

  it('call quality is Bluetooth below 32 kHz; music, wired and speakers are not', () => {
    for (const hz of [8000, 16000, 24000]) expect(M.inHeadsetMode(AIRPODS(hz)), hz).toBe(true);
    for (const hz of [32000, 44100, 48000]) expect(M.inHeadsetMode(AIRPODS(hz)), hz).toBe(false);
    // A wired or USB headset at 16 kHz has no profile to switch back from.
    expect(M.inHeadsetMode({ name: 'USB Headset', rate: 16000, bluetooth: false })).toBe(false);
    expect(M.inHeadsetMode(SPEAKERS)).toBe(false);
    expect(M.inHeadsetMode(null)).toBe(false);
    expect(M.inHeadsetMode(AIRPODS(0))).toBe(false);
  });

  it('speakers, or AirPods already on music: resume at once, no waiting', async () => {
    for (const out of [SPEAKERS, AIRPODS(48000)]) {
      const c = clock();
      const r = await M.untilMusicQuality(reads(out), { wait: c.wait, now: c.now });
      expect(r).toMatchObject({ state: 'ready', ms: 0 });
      expect(c.waits).toEqual([]);
    }
  });

  it('in call quality: waits for the switch back, then a moment for the music link', async () => {
    const c = clock();
    const r = await M.untilMusicQuality(
      reads(AIRPODS(24000), AIRPODS(24000), AIRPODS(24000), AIRPODS(48000)),
      { wait: c.wait, now: c.now },
    );
    expect(r).toEqual({ state: 'back', ms: 300 + M.QUALITY_WAIT.settleMs, name: 'AirPods Pro', from: 24000, to: 48000 });
    expect(c.waits).toEqual([100, 100, 100, M.QUALITY_WAIT.settleMs]);
  });

  it('a look that cannot read the device mid-switch is not "back"', async () => {
    const c = clock();
    const r = await M.untilMusicQuality(reads(AIRPODS(16000), null, null, AIRPODS(44100)), { wait: c.wait, now: c.now });
    expect(r).toMatchObject({ state: 'back', from: 16000, to: 44100 });
    expect(r.ms).toBe(300 + M.QUALITY_WAIT.settleMs);
  });

  it('never waits forever: something else may hold the mic (a call)', async () => {
    const c = clock();
    const r = await M.untilMusicQuality(reads(AIRPODS(16000)), { wait: c.wait, now: c.now });
    expect(r).toMatchObject({ state: 'timeout', ms: M.QUALITY_WAIT.capMs, from: 16000 });
    expect(M.QUALITY_WAIT.capMs).toBeLessThanOrEqual(5000);
  });

  it('cannot read the output at all: the old fixed pause', async () => {
    const c = clock();
    const r = await M.untilMusicQuality(reads(null), { wait: c.wait, now: c.now });
    expect(r).toEqual({ state: 'unknown', ms: M.QUALITY_WAIT.unknownMs });
  });

  it('a new recording during the wait calls it off', async () => {
    const c = clock();
    const read = reads(AIRPODS(24000));
    const r = await M.untilMusicQuality(read, { wait: c.wait, now: c.now, cancelled: () => c.now() >= 200 });
    expect(r).toMatchObject({ state: 'cancelled', ms: 200 });
    expect(read.count).toBe(2);   // stopped looking
  });
});

describe('AirPods: the mic lets go before the music comes back', () => {
  const PILL = read('ipc', 'pill.js');
  const FB = read('floating-btn.js');
  const PRE = read('preload-strip.js');
  const MIC = read('lib', 'macMic.js');
  it('main asks the strip to release the mic, then waits for full quality (macOS)', () => {
    const res = PILL.slice(PILL.indexOf('function resumeMedia() {'));
    expect(res).toMatch(/if \(_headsetModeNow\(\)\) \{\s+try \{ state\.sendToWindow\(state\.miniStripWindow, 'pill-release-mic'\); \} catch \{ \/\* resume anyway \*\/ \}\s+\}\s+_macResumeWhenReady\(\)/);
    expect(PRE).toContain('onReleaseMic: (cb) => ipcRenderer.on("pill-release-mic", () => cb()),');
    const wait = PILL.slice(PILL.indexOf('async function _macResumeWhenReady() {'), PILL.indexOf('function resumeMedia() {'));
    expect(wait).toContain("require('../lib/mediaPause').untilMusicQuality(");
    expect(wait).toContain("return require('../lib/macMic').getDefaultOutput();");
    expect(wait).toContain('cancelled: () => seq !== _macResumeSeq');
    // Called off: the music stays paused for the new recording, never played.
    expect(wait).toMatch(/if \(seq !== _macResumeSeq\) return;[\s\S]*_resumeMacOS\(\);\s*\}\s*$/);
  });
  // With music on, every take used to let go of the mic at its end, for
  // speakers too: a quick second take found it closed and lost its first
  // words, where without music the mic waits 3 s and the take reaches back.
  it('only headphones in their headset profile make the mic let go early', () => {
    const fn = PILL.slice(PILL.indexOf('function _headsetModeNow() {'), PILL.indexOf('function resumeMedia() {'));
    expect(fn).toContain("try { out = require('../lib/macMic').getDefaultOutput(); } catch { out = null; }");
    // Unreadable is treated as headphones: AirPods keep the old, safe path.
    expect(fn).toContain("return !out || require('../lib/mediaPause').inHeadsetMode(out);");
    const M = require_(path.join(DESKTOP, 'lib', 'mediaPause.js'));
    const decide = (out) => !out || M.inHeadsetMode(out);
    expect(decide({ name: 'AirPods Pro', rate: 24000, bluetooth: true })).toBe(true);    // their mic was open
    expect(decide({ name: 'AirPods Pro', rate: 48000, bluetooth: true })).toBe(false);   // the Mac's mic listened
    expect(decide({ name: 'MacBook Pro Speakers', rate: 48000, bluetooth: false })).toBe(false);
    expect(decide(null)).toBe(true);
  });
  it('a recording during the wait keeps the music paused, and resumes it after', () => {
    const pause = PILL.slice(PILL.indexOf('function pauseMedia(pressedAt) {'), PILL.indexOf('async function _macResumeWhenReady() {'));
    expect(pause).toMatch(/if \(_macResumeWaiting\) \{\s+_macResumeWaiting = false;\s+_macResumeSeq\+\+;\s+_mediaPausedByUs = true;/);
    // Before the guard that would otherwise see "not paused by us" and look
    // again, finding nothing playing (it is still paused).
    expect(pause.indexOf('if (_macResumeWaiting)')).toBeLessThan(pause.indexOf('if (_mediaPausedByUs || _pauseInFlight) return;'));
  });
  it('CoreAudio reads the default output: rate, Bluetooth or not, name', () => {
    expect(MIC).toContain("const kAudioHardwarePropertyDefaultOutputDevice     = 0x644F7574; // 'dOut'");
    expect(MIC).toContain("const kAudioDevicePropertyNominalSampleRate         = 0x6E737274; // 'nsrt'");
    expect(MIC).toContain("const kAudioDevicePropertyTransportType             = 0x7472616E; // 'tran'");
    expect(MIC).toContain("const kAudioDeviceTransportTypeBluetooth            = 0x626C7565; // 'blue'");
    expect(MIC).toContain("const kAudioDeviceTransportTypeBluetoothLE          = 0x626C6561; // 'blea'");
    expect(MIC).toContain('rate: rateBuf.readDoubleLE(0),');
    // Off a Mac: unread, so the resume falls back to the fixed pause.
    expect(require_(path.join(DESKTOP, 'lib', 'macMic.js')).getDefaultOutput()).toBe(null);
  });
  it('the strip lets go, never mid-recording', () => {
    expect(FB).toMatch(/window\.floatAPI\.onReleaseMic\(\(\) => \{\s+if \(\(rec && rec\.state !== 'inactive'\) \|\| cur === S\.LISTENING\) return;\s+if \(_mic\) _mic\.releaseForMusic\(\);/);
    // lib/readyMic.js lets go only of a mic it does not keep ready: a headset
    // is never kept ready, and a mic that is kept ready is not holding any
    // headphones in call mode (ready-mic.test.js drives both).
    const RM = read('lib/readyMic.js');
    expect(RM).toMatch(/function releaseForMusic\(\) \{\s+if \(busy \|\| !stream \|\| lastPolicy\.keep\) return false;\s+_close\('so the music resumes at full quality'\);/);
    // The idle release of a mic that is not kept ready: three seconds later.
    expect(RM).toMatch(/idleTimer = setTimer\(\(\) => \{ idleTimer = null; if \(!busy\) _close\(`after idle \(\$\{lastPolicy\.why\}\)`\); \}, IDLE_RELEASE_MS\);/);
    expect(RM).toContain('const IDLE_RELEASE_MS = 3000;');
  });
});

/**
 * THE CHAT MIC LEFT THE MUSIC PLAYING. The hotkeys and the strip's mic pause
 * the music and bring it back; the mic in the main window's chat composer did
 * neither, because it records in its own renderer and main only heard about it
 * to grey out the strip's mic.
 */
describe('every mic button pauses the music and brings it back', () => {
  const STRIP = read('ipc', 'strip.js');
  const on = (ch) => STRIP.slice(STRIP.indexOf(`ipcMain.on('${ch}'`), STRIP.indexOf('});', STRIP.indexOf(`ipcMain.on('${ch}'`)));

  it('the strip mic: paused when it starts, resumed when it stops', () => {
    expect(on('strip:mic-started')).toContain("require('./pill').pauseMedia();");
    expect(STRIP).toMatch(/ipcMain\.on\("strip:resume-media", \(\) => \{\s+try \{ require\('\.\/pill'\)\.resumeMedia\(\); \} catch \{\}/);
  });

  it('the chat composer mic: the same', () => {
    expect(on('overlay:mic-started')).toContain("try { require('./pill').pauseMedia(); } catch {");
    expect(on('overlay:mic-stopped')).toContain("try { require('./pill').resumeMedia(); } catch {");
    expect(read('preload.js')).toContain("overlayMicStarted: () => ipcRenderer.send('overlay:mic-started'),");
    expect(read('preload.js')).toContain("overlayMicStopped: () => ipcRenderer.send('overlay:mic-stopped'),");
  });

  it('the composer says "stopped" once it has let go of the mic, sent or thrown away', () => {
    const H = read('src', 'overlay', 'ipc-handlers.js');
    const stop = H.slice(H.indexOf('rec.onstop = async () => {'), H.indexOf('rec.start(250);'));
    // Let go first, so AirPods can leave call quality before the music returns.
    expect(stop.indexOf('_releaseMic();')).toBeGreaterThan(-1);
    expect(stop.indexOf('_releaseMic();')).toBeLessThan(stop.indexOf('window.electronAPI.overlayMicStopped()'));
    // Before the early return for a cancelled take, so a cancel resumes too.
    expect(stop.indexOf('window.electronAPI.overlayMicStopped()')).toBeLessThan(stop.indexOf('if (cancelled || !chunks.length)'));
    // "Started" only once it is really recording: a refused mic pauses nothing.
    const start = H.slice(H.indexOf('async function _startVoiceInput() {'), H.indexOf('function _stopVoiceInput('));
    expect(start.indexOf('window.electronAPI.overlayMicStarted()')).toBeGreaterThan(start.indexOf('rec.start(250);'));
    expect(start.slice(start.indexOf('} catch (err) {'))).not.toContain('overlayMicStarted');
  });
});

describe('browser videos (lib/browserMediaMac.js)', () => {
  const B = require_(path.join(DESKTOP, 'lib', 'browserMediaMac.js'));

  it('knows the browser from the process making the sound', () => {
    expect(B.browserFor('com.apple.WebKit.GPU')).toBe('Safari');
    expect(B.browserFor('com.apple.safari')).toBe('Safari');
    expect(B.browserFor('com.google.Chrome.helper')).toBe('Google Chrome');
    expect(B.browserFor('com.microsoft.edgemac.helper')).toBe('Microsoft Edge');
    expect(B.browserFor('com.brave.Browser.helper')).toBe('Brave Browser');
    expect(B.browserFor('company.thebrowser.Browser.helper')).toBe('Arc');
    expect(B.browserFor('com.spotify.client')).toBe(null);
  });

  // A stand-in page: three media elements, one playing.
  const page = () => {
    const make = (paused) => {
      const attrs = {};
      const m = {
        paused, ended: false, played: 0,
        pause() { this.paused = true; }, play() { this.paused = false; this.played++; return Promise.resolve(); },
        setAttribute(k, v) { attrs[k] = v; }, removeAttribute(k) { delete attrs[k]; }, attrs,
      };
      return m;
    };
    const els = [make(false), make(true), make(true)];
    const document = {
      querySelectorAll(sel) {
        if (sel === 'video,audio') return els;
        if (sel === '[data-qm-paused]') return els.filter((e) => e.attrs['data-qm-paused']);
        return [];
      },
    };
    return { els, run: (cmd) => new Function('document', `return ${B.pageScript(cmd)}`)(document) };
  };

  it('pauses only what is playing, and plays only what it paused', () => {
    const p = page();
    expect(p.run('pause')).toBe('1');
    expect(p.els.map((e) => e.paused)).toEqual([true, true, true]);
    expect(p.run('play')).toBe('1');
    // The one it paused plays again; the two the user had paused stay paused.
    expect(p.els.map((e) => e.paused)).toEqual([false, true, true]);
    expect(p.els[1].played + p.els[2].played).toBe(0);
    expect(p.run('play')).toBe('0');   // nothing marked twice
  });

  it('the AppleScript: every tab of every window, the right verb per browser', () => {
    // Single quotes only, so the page script sits inside an AppleScript string as it is.
    expect(B.pageScript('pause')).not.toContain('"');
    expect(B.pageScript('play')).not.toContain('"');
    const chrome = B.buildAppleScript('Google Chrome', 'pause');
    expect(chrome).toContain('tell application "Google Chrome"');
    expect(chrome).toContain('repeat with t in (every tab of w)');
    expect(chrome).toContain('set r to execute t javascript "(function(){');
    expect(B.buildAppleScript('Safari', 'play')).toContain('set r to do JavaScript "(function(){');
    expect(() => B.buildAppleScript('Netscape', 'pause')).toThrow();
  });

  it('reads the answer: done, nothing, the switch off, Automation refused', () => {
    expect(B.parseResult('QMOK:2')).toEqual({ kind: 'done', count: 2 });
    expect(B.parseResult('QMOK:0')).toEqual({ kind: 'none', count: 0 });
    expect(B.parseResult('QMERR:Executing JavaScript through AppleScript is turned off. To turn it on…').kind).toBe('no-js');
    expect(B.parseResult("QMERR:You must enable the 'Allow JavaScript from Apple Events' option").kind).toBe('no-js');
    expect(B.parseResult('QMERR:Not authorized to send Apple events to Google Chrome. (-1743)').kind).toBe('not-allowed');
    expect(B.parseResult('', 'osascript timed out').kind).toBe('error');
  });

  it('run() never rejects', async () => {
    const exec = (_cmd, _args, _opts, cb) => cb(null, 'QMOK:1\n', '');
    await expect(B.run('Safari', 'pause', { exec })).resolves.toEqual({ kind: 'done', count: 1 });
    const failing = (_cmd, _args, _opts, cb) => cb(new Error('boom'), '', 'boom');
    await expect(B.run('Safari', 'pause', { exec: failing })).resolves.toMatchObject({ kind: 'error' });
  });
});
