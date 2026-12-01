import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * THE MAC-NATIVE → WHISPER FALLBACK ACTUALLY RECEIVES AUDIO.
 *
 * Field report, one meeting, in order:
 *
 *   [meeting] transcription mode: LOCAL (engine=mac-native, capture=none)
 *   [localMeeting] started — engine=mac-native, procs=1
 *   [localMeeting:mac] exit code=null
 *   [localMeeting] mac-native helper exited (code=null) mid-recording —
 *                  falling back to bundled whisper engine
 *   [localMeeting] whisper fallback active — transcription resumed
 *   [localMeeting:Me] status=listening
 *   [localMeeting:others] status=listening
 *   [meeting] ⚠ NO audio chunks for 3.0s — recording stalled
 *
 * "Transcription resumed" and "recording stalled", 1.6 seconds apart. The
 * fallback swapped engines and spawned two whisper children that then sat
 * listening to nothing for the rest of the meeting, because mac-native runs
 * with captureMode 'none' — the renderer never opened the mic, on purpose, and
 * nothing told it to start.
 *
 * These are source assertions: the path needs a live Swift helper, an electron
 * webContents and a real microphone to execute (see CLAUDE.md on this file's
 * neighbours). Each one pins a link in the chain that was missing.
 */

describe('the fallback tells the renderer to start capturing', () => {
  const stream = read('lib/localMeetingStream.js');

  it('start() accepts the hook', () => {
    expect(stream).toMatch(/this\._onCaptureMode = typeof opts\.onCaptureMode === 'function'/);
  });

  // BEFORE, not after: the first PCM to arrive should find a helper's stdin
  // waiting for it, not race the spawn.
  it('fires it BEFORE the whisper channels spawn', () => {
    const exit = stream.slice(stream.indexOf("this._macFallbackTried = true"));
    const fire = exit.indexOf('this._onCaptureMode(');
    const spawn = exit.indexOf('this._startWhisperChannels()');
    expect(fire).toBeGreaterThan(-1);
    expect(spawn).toBeGreaterThan(-1);
    expect(fire).toBeLessThan(spawn);
  });

  it('asks for pcm specifically', () => {
    expect(stream).toMatch(/this\._onCaptureMode\('pcm'\)/);
  });

  // A fallback with no hook wired produces exactly the original bug, silently.
  it('complains loudly if nothing is wired to it', () => {
    const exit = stream.slice(stream.indexOf("this._macFallbackTried = true"));
    expect(exit).toMatch(/no onCaptureMode hook — whisper will receive NO audio/);
  });

  // What made the bug survive review was a comment asserting the renderer was
  // already streaming PCM under mac-native — the opposite of true. The text is
  // still in the file, quoted, as the record of what was wrong; what matters is
  // that the correction sits with it.
  it('records that the old claim was false', () => {
    const exit = stream.slice(stream.indexOf('mac-native helper died while recording'));
    const claim = exit.indexOf('renderer is already streaming PCM');
    const correction = exit.indexOf('That was false');
    expect(claim).toBeGreaterThan(-1);
    expect(correction).toBeGreaterThan(claim);
  });
});

describe('main routes the change to the window holding the mic', () => {
  const meeting = read('ipc/meeting.js');

  // The premise of the whole bug: mac-native means the renderer captures
  // NOTHING. If this ever stops being true the fallback stops being necessary,
  // and this test should be the thing that says so.
  it('mac-native still starts with captureMode none', () => {
    expect(meeting).toMatch(/captureMode = \(eng === 'mac-native'\) \? 'none' : 'pcm'/);
  });

  it('remembers which webContents started the meeting', () => {
    expect(meeting).toMatch(/_captureOwner = _event && _event\.sender \? _event\.sender : null/);
  });

  it('passes the hook to the recorder', () => {
    expect(meeting).toMatch(/onCaptureMode: _sendCaptureMode/);
  });

  /**
   * POINT-TO-POINT, NOT A BROADCAST. Both the overlay and the strip can start a
   * meeting and only the starter opens the mic; telling both to start capturing
   * would put two renderers on the same input device.
   */
  it('sends to that one window rather than broadcasting', () => {
    const fn = meeting.slice(meeting.indexOf('function _sendCaptureMode'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toMatch(/wc\.send\('meeting:capture-mode'/);
    expect(body).not.toMatch(/_broadcastMeeting/);
  });

  // A recording whose window has gone is unrescuable from here. Saying so beats
  // a silent recording nobody can account for afterwards.
  it('says so when the owner window is gone instead of failing quietly', () => {
    const fn = meeting.slice(meeting.indexOf('function _sendCaptureMode'));
    expect(fn.slice(0, 900)).toMatch(/console\.error[\s\S]*record silence/);
  });
});

describe('the renderer picks the audio up', () => {
  it('preload exposes the channel', () => {
    expect(read('preload.js')).toMatch(
      /onMeetingCaptureMode:\s*\(cb\)\s*=> ipcRenderer\.on\('meeting:capture-mode'/
    );
  });

  const overlay = read('src/overlay/meetings.js');
  const listener = overlay.slice(overlay.indexOf('onMeetingCaptureMode'));
  const body = listener.slice(0, listener.indexOf('\n} catch {}'));

  it('starts PCM capture on the change', () => {
    expect(body).toMatch(/await _startPcmCapture\(systemSourceId\)/);
  });

  it('ignores anything that is not a switch TO pcm', () => {
    expect(body).toMatch(/if \(captureMode !== 'pcm'\) return/);
  });

  // Double-opening the mic would give the whisper children two taps on the same
  // device, and the second would fight the first for it.
  it('will not open a second tap over a live one', () => {
    expect(body).toMatch(/if \(_pcm\.active\(\)\) return/);   // was _pcmCtxs.length, before the capture moved to a shared module
  });

  it('ignores a change that is not for a recording this window owns', () => {
    expect(body).toMatch(/if \(!_recording\) return/);
  });

  // The mac path returns null here and the Windows display can have changed in
  // the minutes since the meeting began, so it re-asks rather than closing over
  // the value start() had.
  it('re-asks for the system source rather than reusing a stale one', () => {
    expect(body).toMatch(/meetingGetSystemSource\(\)/);
  });
});

/**
 * THE STRIP NOW HONOURS captureMode — the gap this file used to record.
 *
 * It called meetingStart() and then built webm MediaRecorders unconditionally,
 * so starting a meeting from the strip with on-device transcription selected
 * fed opus-in-webm to a helper that reads raw 16 kHz s16le PCM. Nothing errored:
 * VAD reported `peak=1.000 rms=0.58 speech=false`, the meeting ended `0
 * segments`, and the only clue was main logging `capture=pcm` one line above the
 * renderer logging `mimeType=audio/webm`.
 *
 * The old test here asserted the gap was still open and said to delete it when
 * closed. This is that deletion, replaced by the assertions that keep it closed.
 */
describe('the strip honours captureMode', () => {
  const strip = read('src/strip/app-context.js');

  it('reads the mode main actually returned', () => {
    expect(strip).toMatch(/captureMode = result\.captureMode \|\| 'webm'/);
  });

  it('branches BEFORE any MediaRecorder is constructed', () => {
    const start = strip.slice(strip.indexOf('captureMode = result.captureMode'));
    const pcmAt = start.indexOf("captureMode === 'pcm'");
    const recAt = start.indexOf('new MediaRecorder');
    expect(pcmAt).toBeGreaterThan(-1);
    expect(recAt).toBeGreaterThan(-1);
    expect(pcmAt, 'a recorder is built before the pcm branch is taken').toBeLessThan(recAt);
  });

  it("does not open the mic when the native helper owns it", () => {
    // captureMode 'none' is mac-native: the Swift helper captures for itself, so
    // the renderer opening the mic is contention, not a second source.
    expect(strip).toMatch(/if \(captureMode === 'none'\) return;/);
  });

  it('uses the SHARED capture, not a second copy of it', () => {
    // Two implementations is how the strip and the overlay drifted apart.
    expect(strip).toMatch(/from '\.\.\/shared\/pcmCapture\.js'/);
    const overlay = read('src/overlay/meetings.js');
    expect(overlay).toMatch(/from '\.\.\/shared\/pcmCapture\.js'/);
    // …and the maths lives in exactly one place.
    expect(strip).not.toMatch(/0x7fff/);
    expect(overlay).not.toMatch(/0x7fff/);
  });

  it('tears the PCM graph down on stop', () => {
    // It holds its own streams and AudioContexts; neither MediaRecorder handle
    // reaches them, so without this the mic stays open after the meeting.
    const from = strip.indexOf('async function _stopMeetingCapture');
    expect(from).toBeGreaterThan(-1);
    // To the end of that function, not a guessed number of characters.
    const stop = strip.slice(from, strip.indexOf('\n}', from));
    expect(stop).toMatch(/_pcm\.stop\(\)/);
  });
});

/**
 * A HELPER THAT SPAWNS AND NEVER SPEAKS.
 *
 * The second field report, on the build that fixed the first one:
 *
 *   [meeting] transcription mode: LOCAL (engine=mac-native, capture=none)
 *   [localMeeting] started — engine=mac-native, procs=1
 *   [meeting] ⚠ NO audio chunks for 3.0s — recording stalled
 *   …nothing, for the rest of the meeting…
 *
 * No `exit code=`, so the previous fallback never armed — the helper did not
 * die. It spawned, stayed alive, and emitted nothing: no `status`, no `error`,
 * no stderr. The Swift helper's first act is to emit
 * `{"type":"status","status":"listening"}`, or `speech-not-authorized` and
 * exit 2, so silence means it is wedged inside
 * SFSpeechRecognizer.requestAuthorization — a consent dialog that was never
 * answered, or never shown.
 *
 * There is no event for "a process is fine but idle", so the only instrument
 * is a deadline.
 */
describe('a mac-native helper that never speaks', () => {
  const stream = read('lib/localMeetingStream.js');

  it('is watched from the moment it spawns', () => {
    // Sliced to the branch's own `} else {`, not to a character count: the
    // block grew (locale + the diarization audio dump) and a fixed window
    // silently stopped covering the line it is asserting on, reporting the
    // watchdog as MISSING rather than as out of view.
    const at = stream.indexOf("if (this._engine === 'mac-native')");
    const spawnBlock = stream.slice(at, stream.indexOf('} else {', at));
    expect(spawnBlock).toMatch(/this\._armSilenceWatch\(rec\)/);
    // …and after the spawn it is watching, not before it exists.
    expect(spawnBlock.indexOf('_armSilenceWatch'))
      .toBeGreaterThan(spawnBlock.indexOf('const child = spawn('));
  });

  it('falls back through the SAME path as a helper that died', () => {
    // Two failure shapes, one recovery. Two copies would be two chances for the
    // silent case to get a fallback that forgets to ask for PCM.
    expect(stream).toMatch(/_fallbackToWhisper\(`helper exited \(code=\$\{code\}\)`/);
    expect(stream).toMatch(/_fallbackToWhisper\('helper never produced output'/);
    expect(stream.match(/_startWhisperChannels\(\)\s*\n\s*\.then/g) || []).toHaveLength(1);
  });

  it('is guarded so the two paths cannot both fire', () => {
    const fn = stream.slice(stream.indexOf('_fallbackToWhisper(reason, exitCode)'));
    expect(fn.slice(0, 200)).toMatch(/if \(this\._macFallbackTried\) return/);
  });

  // stderr counts as life: the point is to catch TOTAL silence, not a helper
  // that is complaining but running.
  it('accepts any output at all as a sign of life', () => {
    // Anchor on the METHOD, not its call site — the call comes first in the file.
    const fn = stream.slice(stream.indexOf('_armSilenceWatch(rec) {'));
    expect(fn.slice(0, 1400)).toMatch(/rec\.lastOutputAt/);
  });

  it('names the likeliest cause instead of just reporting silence', () => {
    expect(stream).toMatch(/Speech Recognition consent was never granted/);
  });

  it('is cleared when the meeting stops, so it cannot fire into a dead recorder', () => {
    // In stop(), between clearing the recording flag and draining the helpers.
    const stop = stream.slice(stream.indexOf('this._recording = false;\n    this.endedAt'));
    expect(stop.slice(0, 300)).toMatch(/this\._clearSilenceWatch\(\)/);
    // And whenever a fallback takes over, so it can't fire at the new engine.
    const fb = stream.slice(stream.indexOf('_fallbackToWhisper(reason, exitCode)'));
    expect(fb.slice(0, 400)).toMatch(/this\._clearSilenceWatch\(\)/);
  });
});

/**
 * THE WATCHDOG THAT CRIED STALL.
 *
 * `_lastChunkAt` is stamped only by the mic/system chunk IPC handlers. Under
 * captureMode 'none' the renderer sends no chunks BY DESIGN, so the flow
 * watchdog fired three seconds into every healthy mac-native meeting and said
 * the recording had stalled. It cost real time, and it masked the actual fault.
 */
describe('the audio-flow watchdog only runs when audio should be flowing', () => {
  const meeting = read('ipc/meeting.js');

  it('is off for a self-capturing engine', () => {
    const fn = meeting.slice(meeting.indexOf('function _startChunkWatchdog'));
    expect(fn.slice(0, 400)).toMatch(/if \(captureMode === 'none'\)[\s\S]{0,120}return/);
  });

  it('is told the capture mode at start', () => {
    expect(meeting).toMatch(/_startChunkWatchdog\(captureMode\)/);
  });

  // The engine can swap to whisper mid-meeting, and from that moment chunks
  // SHOULD be arriving — so the watchdog becomes meaningful and is armed.
  it('is armed when the engine swaps to one the renderer feeds', () => {
    const fn = meeting.slice(meeting.indexOf('function _sendCaptureMode'));
    expect(fn.slice(0, 1400)).toMatch(/if \(captureMode !== 'none'\) _startChunkWatchdog\(captureMode\)/);
  });
});

/**
 * ONE DENIED CONSENT USED TO BE PERMANENT.
 *
 * `meetingAudioPrimed` was set BEFORE awaiting the request and the answer was
 * discarded, so a first Record that was denied — or never answered — spent the
 * only attempt. Every later meeting skipped the consent and handed the helper a
 * permission it did not have.
 */
describe('Speech Recognition consent', () => {
  const meeting = read('ipc/meeting.js');

  // The request moved OFF the Record path in v1.0.864 — awaiting it there hung
  // `meeting:start` for two minutes a press. It still asks, and still keeps the
  // answer; it just no longer makes the user wait for it. See
  // "the Speech consent never blocks a Record press" below.
  it('stores the ANSWER, not merely the fact that it asked', () => {
    expect(meeting).toMatch(/requestSpeechAuth\(\)/);
    expect(meeting).toMatch(/store\.set\('meetingSpeechAuthorized', !!granted\)/);
  });

  it('asks again while the answer is still not yes', () => {
    expect(meeting).toMatch(/!store\.get\('meetingSpeechAuthorized', false\)/);
  });

  it('says what to do about a refusal rather than failing later and silently', () => {
    expect(meeting).toMatch(/Privacy & Security → Speech Recognition/);
  });

  // Recovery costs the opening seconds of the meeting; when the answer is
  // already known there is no reason to pay it.
  it('skips mac-native entirely when consent is known to be missing', () => {
    expect(meeting).toMatch(/eng = 'whisper';/);
    expect(meeting).toMatch(/engine: _localEngine/);
  });

  it('the engine option can only downgrade, never upgrade', () => {
    const stream = read('lib/localMeetingStream.js');
    expect(stream).toMatch(
      /this\._engine = \(opts\.engine === 'whisper' && localEngine\(\) !== 'whisper'\) \? 'whisper' : localEngine\(\)/
    );
  });
});

/**
 * "I CLICK RECORD MEETING AND NOTHING HAPPENS."
 *
 * The main-process log for that click contained no `meeting:start` line and no
 * error: the click died inside the overlay renderer, which had four silent
 * early returns and — worse — no console forwarder at all, so neither half of
 * the system could say what happened.
 *
 * The dangerous guard was `_recording || _remoteRecording`, which calls
 * `_showLivePanel()`. When that panel is already on screen the click is a
 * visual no-op, so a flag left stale by a failed start makes the button dead
 * for the rest of the session with no way out but restarting the app.
 */
describe('the Record button cannot fail silently', () => {
  const overlay = read('src/overlay/meetings.js');
  const click = overlay.slice(
    overlay.indexOf('async function _onRecordClick'),
    overlay.indexOf('async function _confirmAndStart')
  );

  it('judges the button that was actually clicked', () => {
    // It used to read mtgRecordBtn/mtgRecordBtn2 whichever one you pressed, so
    // the live-meeting header pill was judged by a different button's state.
    expect(click).toMatch(/e\.currentTarget/);
    expect(click).toMatch(/btn\?\.dataset\.recState/);
  });

  it('names every branch that swallows the click', () => {
    expect(click).toMatch(/still processing the last meeting/);
    expect(click).toMatch(/no finished meeting to open/);
    const start = overlay.slice(overlay.indexOf('async function _startRecording'));
    expect(start.slice(0, 600)).toMatch(/start ignored — already/);
    const confirm = overlay.slice(overlay.indexOf('async function _confirmAndStart'));
    expect(confirm.slice(0, 900)).toMatch(/cancelled at the confirmation dialog/);
  });

  /**
   * MAIN OWNS THE RECORDER, SO MAIN IS THE TRUTH. Trusting the renderer's own
   * flag is what made the button permanently dead; `meeting:is-recording` has
   * existed and been exposed in preload the whole time — the strip already
   * reconciles against it at boot, and the overlay never did.
   */
  it('verifies against main before treating the click as "already recording"', () => {
    expect(click).toMatch(/await window\.electronAPI\.meetingIsRecording\(\)/);
    const ask = click.indexOf('meetingIsRecording()');
    const show = click.indexOf('_showLivePanel(); return;');
    expect(ask).toBeLessThan(show);
  });

  it('heals the stale flags and starts, rather than reopening a panel forever', () => {
    expect(click).toMatch(/main says it is not — clearing and starting fresh/);
    const heal = click.slice(click.indexOf('reallyRecording) {'));
    expect(heal).toMatch(/_recording = false/);
    expect(heal).toMatch(/_remoteRecording = false/);
    expect(heal).toMatch(/_processing = false/);
  });

  // A verification that throws must not make the button dead in a NEW way.
  it('assumes it really is recording if main cannot be reached', () => {
    expect(click).toMatch(/let reallyRecording = true/);
  });
});

describe('the overlay renderer has a voice', () => {
  const wm = read('lib/windowManager.js');

  // The strip got this after a renderer SyntaxError silently dropped every pill
  // notification for a session. The main window — which owns Meetings, Chats,
  // Notes, Settings and the meeting MediaRecorders — never did.
  it('forwards warnings and errors to the terminal', () => {
    const fwd = wm.slice(wm.indexOf("state.mainWindow.webContents.on('console-message'"));
    expect(fwd, 'the main window must have a console forwarder at all').not.toBe('');
    // Electron 35+: one details object; level is 'warning' | 'error' (was 2 | 3).
    expect(fwd.slice(0, 120)).toMatch(/\(\{ level, message, lineNumber: line, sourceId \}\) =>/);
    expect(fwd.slice(0, 700)).toMatch(/if \(level === 'warning' \|\| level === 'error'\)/);
    expect(fwd.slice(0, 700)).toMatch(/\[overlay:\$\{level === 'error' \? 'error' : 'warn'\}\]/);
  });

  // The interesting half of the Record path is deliberate log-level reporting
  // about which guard fired, so a warn-only filter would hide exactly it.
  it('passes [meetings] through at log level too', () => {
    expect(wm).toMatch(/m\.includes\('\[meetings\]'\)\) console\.log\('\[overlay\]', m\)/);
  });
});

/**
 * `meeting:start` NEVER REFUSES IN SILENCE.
 *
 * "I hit Record Meeting and nothing happens" arrived three times, and each time
 * the main-process log ran straight past the press without a word. A refusal in
 * this handler is a plain `return`, and the first line it prints
 * (`transcription mode:`) is most of the way down — so six of the seven ways to
 * say no produced no evidence at all.
 *
 * The macOS mic guard is the worst of them: permissionGuard's explainer dialog
 * fires ONCE PER BOOT, so a second press after a refusal shows the user nothing
 * AND told the log nothing.
 */
describe('every way meeting:start can say no', () => {
  const meeting = read('ipc/meeting.js');
  const start = meeting.slice(meeting.indexOf("ipcMain.handle('meeting:start'"));
  const body = start.slice(0, start.indexOf("ipcMain.on('meeting:renderer-log'"));

  it('says the press arrived at all', () => {
    expect(body).toMatch(/console\.log\('\[meeting\] start requested'\)/);
  });

  // The other end of it: an empty log after a Record press can then only mean
  // the click never reached main.
  it('says when the press got all the way through', () => {
    expect(body).toMatch(/\[meeting\] start OK — capture=/);
  });

  /**
   * THE INVARIANT, not the spelling. A refusal may return `_startRefused(…)` or
   * log on its own line first (the two that also carry a `code` do that, since
   * the renderer branches on the code). What must never exist again is a
   * refusal with nothing said anywhere near it.
   */
  it('leaves no refusal unexplained', () => {
    const silent = [];
    const re = /return \{\s*\n?\s*success: false/g;
    let m;
    while ((m = re.exec(body))) {
      const before = body.slice(Math.max(0, m.index - 320), m.index);
      if (!/REFUSED/.test(before)) silent.push(body.slice(m.index, m.index + 60).split('\n')[0]);
    }
    expect(silent, 'these refuse without logging — route them through _startRefused').toEqual([]);
  });

  it('routes what it can through the one helper', () => {
    expect((body.match(/_startRefused\(/g) || []).length).toBeGreaterThanOrEqual(4);
  });

  it('names the mechanical cause, separately from what the user is told', () => {
    const fn = meeting.slice(meeting.indexOf('function _startRefused'));
    expect(fn.slice(0, 400)).toMatch(/console\.warn\(`\[meeting\] start REFUSED — \$\{why\}`\)/);
    expect(fn.slice(0, 400)).toMatch(/reason: reason \|\| why/);
  });

  it('covers the two refusals that carry a code as well', () => {
    expect(body).toMatch(/start REFUSED — free-plan daily meeting limit reached/);
    expect(body).toMatch(/start REFUSED — the on-device speech model is still downloading/);
  });

  // This one is the reason the whole set exists.
  it('reports the mic guard, whose own explainer only fires once per boot', () => {
    expect(body).toMatch(/macOS microphone permission is not granted/);
    expect(body).toMatch(/explainer fires ONCE PER BOOT/);
  });
});

/**
 * NOTHING IN `meeting:start` MAY WAIT ON A HUMAN.
 *
 * The field report was three Record presses producing three
 * `[meeting] start requested` lines and no verdict at all — the handler entered
 * and never returned. It was awaiting `requestSpeechAuth()`, which spawns the
 * Swift helper's `--request-auth` mode and allows it 120 SECONDS to answer,
 * because a real consent dialog is answered by a person.
 *
 * That was survivable while consent was asked once per machine. It stopped
 * being survivable when the gate became "ask again until it is actually
 * granted" (v1.0.858, my change): every press then blocked for two minutes. And
 * in a dev build it can only ever time out — the prompt needs
 * NSSpeechRecognitionUsageDescription in the HOST app's Info.plist, and
 * `npm start` runs under stock Electron.app.
 */
describe('the Speech consent never blocks a Record press', () => {
  const meeting = read('ipc/meeting.js');
  const start = meeting.slice(meeting.indexOf("ipcMain.handle('meeting:start'"));
  const body = start.slice(0, start.indexOf("ipcMain.on('meeting:renderer-log'"));

  it('is fired, not awaited', () => {
    expect(body).toMatch(/_primeSpeechAuth\(store\)/);
    expect(body, 'awaiting this is the two-minute hang').not.toMatch(/await[^\n]*requestSpeechAuth/);
  });

  // Three impatient presses must not spawn three helpers each holding a process
  // for the full timeout.
  it('runs one request at a time', () => {
    const fn = meeting.slice(meeting.indexOf('function _primeSpeechAuth'));
    expect(fn.slice(0, 900)).toMatch(/if \(_speechAuthInFlight\) return/);
  });

  it('still records the answer when it eventually lands', () => {
    const fn = meeting.slice(meeting.indexOf('function _primeSpeechAuth'));
    expect(fn.slice(0, 1400)).toMatch(/store\.set\('meetingSpeechAuthorized', !!granted\)/);
  });

  it('stops asking once it is granted', () => {
    const fn = meeting.slice(meeting.indexOf('function _primeSpeechAuth'));
    expect(fn.slice(0, 900)).toMatch(/if \(store\.get\('meetingSpeechAuthorized', false\)\) return/);
  });

  /**
   * WHY NOT AWAITING IS CORRECT, not merely expedient: the answer selects an
   * ENGINE, and the engine it selects when the answer is missing is whisper —
   * which is where the recording goes anyway. Nothing about starting a
   * recording depends on knowing this now.
   */
  it('leaves the engine downgrade as the thing that consumes the answer', () => {
    expect(body).toMatch(/eng === 'mac-native'[\s\S]{0,200}meetingSpeechAuthorized/);
  });

  // The other await in this handler that resolves only when a person acts. It
  // is legitimate — but the "starting" broadcast is further down, so every
  // surface reads idle while it waits, and the log has to say why.
  it('says what it is waiting for at the microphone prompt', () => {
    expect(body).toMatch(/awaiting the macOS microphone prompt/);
  });
});

/**
 * …AND THE STRIP IS A CAPTURE OWNER TOO.
 *
 * The block above proves the OVERLAY picks the fallback up, and that is exactly
 * as far as it went. `meeting:capture-mode` is sent point-to-point to whichever
 * window called meeting:start, so the overlay's listener is worth nothing when
 * the strip is the one holding the recording — and the strip had neither the
 * preload binding nor the handler.
 *
 * How it presented: a meeting started from the strip's record button transcribed
 * NOTHING, while the same meeting started from the main window was fine. On
 * macOS 26 the native SpeechAnalyzer engine answers 'none' and the strip
 * correctly opens no microphone; when that engine fell back to whisper, the
 * message telling the strip to start feeding PCM arrived nowhere. The whisper
 * children sat at `status=listening` on silence and the meeting saved empty.
 *
 * Both surfaces, or the next fallback finds the other half missing again.
 */
describe('the strip picks the audio up as well', () => {
  const strip = read('src/strip/app-context.js');

  it('preload-strip exposes the channel', () => {
    expect(read('preload-strip.js')).toMatch(
      /onMeetingCaptureMode:\s*\(cb\)\s*=> ipcRenderer\.on\('meeting:capture-mode'/
    );
  });

  const listener = strip.slice(strip.indexOf('onMeetingCaptureMode'));
  const body = listener.slice(0, listener.indexOf('\n} catch {}'));

  it('starts PCM capture on the change', () => {
    expect(body).toMatch(/await _pcm\.start\(/);
  });

  it('ignores anything that is not a switch TO pcm', () => {
    expect(body).toMatch(/if \(captureMode !== 'pcm'\) return;/);
  });

  it('does not open a second microphone on a recording it does not own', () => {
    // _pcm.active() guards the double-start; _meetingRecording guards feeding a
    // meeting the OVERLAY owns, which would be two renderers on one device.
    expect(body).toMatch(/if \(_pcm\.active\(\)\) return;/);
    expect(body).toMatch(/if \(!_meetingRecording\) return;/);
  });

  it('re-asks for the system source instead of reusing the one from start', () => {
    // On Windows the display can have changed in the minutes since the meeting
    // began; on macOS it is null either way.
    expect(body).toMatch(/meetingGetSystemSource\(\)/);
  });
});
