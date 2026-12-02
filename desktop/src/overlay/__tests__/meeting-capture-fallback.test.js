import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');


describe('the fallback tells the renderer to start capturing', () => {
  const stream = read('lib/localMeetingStream.js');

  it('start() accepts the hook', () => {
    expect(stream).toMatch(/this\._onCaptureMode = typeof opts\.onCaptureMode === 'function'/);
  });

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

  it('complains loudly if nothing is wired to it', () => {
    const exit = stream.slice(stream.indexOf("this._macFallbackTried = true"));
    expect(exit).toMatch(/no onCaptureMode hook — whisper will receive NO audio/);
  });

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

  it('mac-native still starts with captureMode none', () => {
    expect(meeting).toMatch(/captureMode = \(eng === 'mac-native'\) \? 'none' : 'pcm'/);
  });

  it('remembers which webContents started the meeting', () => {
    expect(meeting).toMatch(/_captureOwner = _event && _event\.sender \? _event\.sender : null/);
  });

  it('passes the hook to the recorder', () => {
    expect(meeting).toMatch(/onCaptureMode: _sendCaptureMode/);
  });

  it('sends to that one window rather than broadcasting', () => {
    const fn = meeting.slice(meeting.indexOf('function _sendCaptureMode'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toMatch(/wc\.send\('meeting:capture-mode'/);
    expect(body).not.toMatch(/_broadcastMeeting/);
  });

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

  it('will not open a second tap over a live one', () => {
    expect(body).toMatch(/if \(_pcm\.active\(\)\) return/);
  });

  it('ignores a change that is not for a recording this window owns', () => {
    expect(body).toMatch(/if \(!_recording\) return/);
  });

  it('re-asks for the system source rather than reusing a stale one', () => {
    expect(body).toMatch(/meetingGetSystemSource\(\)/);
  });
});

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
    expect(strip).toMatch(/if \(captureMode === 'none'\) return;/);
  });

  it('uses the SHARED capture, not a second copy of it', () => {
    expect(strip).toMatch(/from '\.\.\/shared\/pcmCapture\.js'/);
    const overlay = read('src/overlay/meetings.js');
    expect(overlay).toMatch(/from '\.\.\/shared\/pcmCapture\.js'/);
    expect(strip).not.toMatch(/0x7fff/);
    expect(overlay).not.toMatch(/0x7fff/);
  });

  it('tears the PCM graph down on stop', () => {
    const from = strip.indexOf('async function _stopMeetingCapture');
    expect(from).toBeGreaterThan(-1);
    const stop = strip.slice(from, strip.indexOf('\n}', from));
    expect(stop).toMatch(/_pcm\.stop\(\)/);
  });
});

describe('a mac-native helper that never speaks', () => {
  const stream = read('lib/localMeetingStream.js');

  it('is watched from the moment it spawns', () => {
    const at = stream.indexOf("if (this._engine === 'mac-native')");
    const spawnBlock = stream.slice(at, stream.indexOf('} else {', at));
    expect(spawnBlock).toMatch(/this\._armSilenceWatch\(rec\)/);
    expect(spawnBlock.indexOf('_armSilenceWatch'))
      .toBeGreaterThan(spawnBlock.indexOf('const child = spawn('));
  });

  it('falls back through the SAME path as a helper that died', () => {
    expect(stream).toMatch(/_fallbackToWhisper\(`helper exited \(code=\$\{code\}\)`/);
    expect(stream).toMatch(/_fallbackToWhisper\('helper never produced output'/);
    expect(stream.match(/_startWhisperChannels\(\)\s*\n\s*\.then/g) || []).toHaveLength(1);
  });

  it('is guarded so the two paths cannot both fire', () => {
    const fn = stream.slice(stream.indexOf('_fallbackToWhisper(reason, exitCode)'));
    expect(fn.slice(0, 200)).toMatch(/if \(this\._macFallbackTried\) return/);
  });

  it('accepts any output at all as a sign of life', () => {
    const fn = stream.slice(stream.indexOf('_armSilenceWatch(rec) {'));
    expect(fn.slice(0, 1400)).toMatch(/rec\.lastOutputAt/);
  });

  it('names the likeliest cause instead of just reporting silence', () => {
    expect(stream).toMatch(/Speech Recognition consent was never granted/);
  });

  it('is cleared when the meeting stops, so it cannot fire into a dead recorder', () => {
    const stop = stream.slice(stream.indexOf('this._recording = false;\n    this.endedAt'));
    expect(stop.slice(0, 300)).toMatch(/this\._clearSilenceWatch\(\)/);
    const fb = stream.slice(stream.indexOf('_fallbackToWhisper(reason, exitCode)'));
    expect(fb.slice(0, 400)).toMatch(/this\._clearSilenceWatch\(\)/);
  });
});

describe('the audio-flow watchdog only runs when audio should be flowing', () => {
  const meeting = read('ipc/meeting.js');

  it('is off for a self-capturing engine', () => {
    const fn = meeting.slice(meeting.indexOf('function _startChunkWatchdog'));
    expect(fn.slice(0, 400)).toMatch(/if \(captureMode === 'none'\)[\s\S]{0,120}return/);
  });

  it('is told the capture mode at start', () => {
    expect(meeting).toMatch(/_startChunkWatchdog\(captureMode\)/);
  });

  it('is armed when the engine swaps to one the renderer feeds', () => {
    const fn = meeting.slice(meeting.indexOf('function _sendCaptureMode'));
    expect(fn.slice(0, 1400)).toMatch(/if \(captureMode !== 'none'\) _startChunkWatchdog\(captureMode\)/);
  });
});

describe('Speech Recognition consent', () => {
  const meeting = read('ipc/meeting.js');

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

describe('the Record button cannot fail silently', () => {
  const overlay = read('src/overlay/meetings.js');
  const click = overlay.slice(
    overlay.indexOf('async function _onRecordClick'),
    overlay.indexOf('async function _confirmAndStart')
  );

  it('judges the button that was actually clicked', () => {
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

  it('assumes it really is recording if main cannot be reached', () => {
    expect(click).toMatch(/let reallyRecording = true/);
  });
});

describe('the overlay renderer has a voice', () => {
  const wm = read('lib/windowManager.js');

  it('forwards warnings and errors to the terminal', () => {
    const fwd = wm.slice(wm.indexOf("state.mainWindow.webContents.on('console-message'"));
    expect(fwd, 'the main window must have a console forwarder at all').not.toBe('');
    expect(fwd.slice(0, 120)).toMatch(/\(\{ level, message, lineNumber: line, sourceId \}\) =>/);
    expect(fwd.slice(0, 700)).toMatch(/if \(level === 'warning' \|\| level === 'error'\)/);
    expect(fwd.slice(0, 700)).toMatch(/\[overlay:\$\{level === 'error' \? 'error' : 'warn'\}\]/);
  });

  it('passes [meetings] through at log level too', () => {
    expect(wm).toMatch(/m\.includes\('\[meetings\]'\)\) console\.log\('\[overlay\]', m\)/);
  });
});

describe('every way meeting:start can say no', () => {
  const meeting = read('ipc/meeting.js');
  const start = meeting.slice(meeting.indexOf("ipcMain.handle('meeting:start'"));
  const body = start.slice(0, start.indexOf("ipcMain.on('meeting:renderer-log'"));

  it('says the press arrived at all', () => {
    expect(body).toMatch(/console\.log\('\[meeting\] start requested'\)/);
  });

  it('says when the press got all the way through', () => {
    expect(body).toMatch(/\[meeting\] start OK — capture=/);
  });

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

  it('reports the mic guard, whose own explainer only fires once per boot', () => {
    expect(body).toMatch(/macOS microphone permission is not granted/);
    expect(body).toMatch(/explainer fires ONCE PER BOOT/);
  });
});

describe('the Speech consent never blocks a Record press', () => {
  const meeting = read('ipc/meeting.js');
  const start = meeting.slice(meeting.indexOf("ipcMain.handle('meeting:start'"));
  const body = start.slice(0, start.indexOf("ipcMain.on('meeting:renderer-log'"));

  it('is fired, not awaited', () => {
    expect(body).toMatch(/_primeSpeechAuth\(store\)/);
    expect(body, 'awaiting this is the two-minute hang').not.toMatch(/await[^\n]*requestSpeechAuth/);
  });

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

  it('leaves the engine downgrade as the thing that consumes the answer', () => {
    expect(body).toMatch(/eng === 'mac-native'[\s\S]{0,200}meetingSpeechAuthorized/);
  });

  it('says what it is waiting for at the microphone prompt', () => {
    expect(body).toMatch(/awaiting the macOS microphone prompt/);
  });
});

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
    expect(body).toMatch(/if \(_pcm\.active\(\)\) return;/);
    expect(body).toMatch(/if \(!_meetingRecording\) return;/);
  });

  it('re-asks for the system source instead of reusing the one from start', () => {
    expect(body).toMatch(/meetingGetSystemSource\(\)/);
  });
});
