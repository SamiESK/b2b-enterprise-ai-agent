import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const R = createRequire(import.meta.url)(path.join(D, 'lib/updateRestart.js'));

/**
 * "What happens if someone is actively using it? In a meeting and it is
 * recording, doing a dictation, mid conversation with command mode?"
 * A downloaded update restarts the app only when none of that is happening
 * AND nobody is at the keyboard (or the screen is locked).
 */
const away = { idleSec: R.IDLE_RESTART_S, locked: false, mainInFront: false, aiInFlight: [] };

describe('when an update may restart the app', () => {
  it('restarts when nothing runs and the user has been away 10 minutes', () => {
    expect(R.restartBlocker(away)).toBe(null);
  });

  it('never during a meeting, or while its notes are written — however long the user has been silent', () => {
    expect(R.restartBlocker({ ...away, meetingBusy: true, idleSec: 3 * 3600 })).toMatch(/meeting/);
    expect(R.restartBlocker({ ...away, meetingBusy: true, locked: true })).toMatch(/meeting/);
  });

  it('never during a dictation', () => {
    expect(R.restartBlocker({ ...away, dictating: true })).toMatch(/dictation/);
  });

  it('never while a command or any AI request is running', () => {
    expect(R.restartBlocker({ ...away, commandTurn: true })).toMatch(/command/);
    expect(R.restartBlocker({ ...away, aiInFlight: ['a chat request'] })).toBe('a chat request is running');
  });

  it('not while the user is active, or has QuickMind in front', () => {
    expect(R.restartBlocker({ ...away, idleSec: R.IDLE_RESTART_S - 1 })).toMatch(/active/);
    expect(R.restartBlocker({ ...away, mainInFront: true })).toMatch(/in front/);
    expect(R.restartBlocker({ ...away, idleSec: NaN })).toMatch(/active/);   // unknown idle time = active
  });

  it('a locked screen counts as away', () => {
    expect(R.restartBlocker({ ...away, idleSec: 0, locked: true, mainInFront: true })).toBe(null);
  });

  it('a Restart the user pressed waits for running work, then one quiet minute — not ten, and in front is fine', () => {
    expect(R.restartBlocker({ asked: true, idleSec: R.ASKED_IDLE_S, mainInFront: true })).toBe(null);
    expect(R.restartBlocker({ asked: true, idleSec: 5, mainInFront: true })).toMatch(/active/);   // reading the notes just written
    expect(R.restartBlocker({ asked: true, idleSec: 600, meetingBusy: true })).toMatch(/meeting/);
    expect(R.restartBlocker({ asked: true, idleSec: 600, dictating: true })).toMatch(/dictation/);
  });

  it('the press itself, with nothing running, restarts at once — the click is input, so idle time is 0', () => {
    expect(R.restartBlocker({ asked: 'now', idleSec: 0, mainInFront: true })).toBe(null);
    expect(R.restartBlocker({ asked: 'now', idleSec: 0, meetingBusy: true })).toMatch(/meeting/);
    expect(R.restartBlocker({ asked: 'now', idleSec: 0, signedOut: true })).toMatch(/signed in/);
  });

  it('never while nobody is signed in: the restarted app would have no window to come back to', () => {
    expect(R.restartBlocker({ ...away, signedOut: true, locked: true })).toMatch(/not signed in/);
    expect(R.restartBlocker({ asked: true, idleSec: 600, signedOut: true })).toMatch(/not signed in/);
  });

  it('never while another app holds the mic for a call, recorded or not', () => {
    expect(R.restartBlocker({ ...away, callActive: true })).toMatch(/call/);
  });
});

describe('the note that an update is waiting', () => {
  it('compares versions by number, not text', () => {
    expect(R.compareVersions('1.0.1018', '1.0.1017')).toBe(1);
    expect(R.compareVersions('1.0.999', '1.0.1000')).toBe(-1);
    expect(R.compareVersions('1.1.0', '1.0.9999')).toBe(1);
    expect(R.compareVersions('1.0.5', '1.0.5')).toBe(0);
  });

  it('installs a newer waiting version at start; forgets an installed one; gives up after two tries', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-pending-'));
    try {
      expect(R.installOnLaunch(dir, '1.0.1017')).toBe(null);                     // nothing waiting
      R.writePending(dir, '1.0.1018');
      expect(R.installOnLaunch(dir, '1.0.1017')).toEqual({ version: '1.0.1018', attempts: 0 });
      R.writePending(dir, '1.0.1018', 2);
      expect(R.installOnLaunch(dir, '1.0.1017')).toBe(null);                     // two failed starts
      R.writePending(dir, '1.0.1019');                                           // a newer one starts over
      expect(R.readPending(dir)).toEqual({ version: '1.0.1019', attempts: 0 });
      expect(R.installOnLaunch(dir, '1.0.1019')).toBe(null);                     // it installed
      expect(existsSync(path.join(dir, R.PENDING_FILE))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('counting AI requests in flight', () => {
  it('a stream counts from first pull until it ends, breaks or throws', async () => {
    async function* gen() { yield 1; yield 2; }
    const tracked = R.trackGenerator('a command', gen);
    const it = tracked();
    expect(R.busyNow()).toEqual([]);              // not started until pulled
    await it.next();
    expect(R.busyNow()).toEqual(['a command']);
    await it.return();                            // the consumer breaks out
    expect(R.busyNow()).toEqual([]);

    async function* boom() { yield 1; throw new Error('x'); }
    const t2 = R.trackGenerator('a command', boom)();
    await t2.next();
    await expect(t2.next()).rejects.toThrow('x');
    expect(R.busyNow()).toEqual([]);
  });

  it('wraps a plain function that returns an async iterable (streamQuickDot)', async () => {
    async function* inner() { yield 'a'; }
    const out = [];
    for await (const v of R.trackGenerator('a QuickDot answer', () => inner())()) out.push(v);
    expect(out).toEqual(['a']);
    expect(R.busyNow()).toEqual([]);
  });

  it('a promise counts until it settles', async () => {
    let done;
    const p = R.trackAsync('a chat request', () => new Promise((r) => { done = r; }))();
    expect(R.busyNow()).toEqual(['a chat request']);
    done('ok');
    expect(await p).toBe('ok');
    expect(R.busyNow()).toEqual([]);
  });

  it('an abandoned request stops counting after 15 minutes, so it cannot block updates forever', () => {
    const t0 = 1_000_000;
    R.beginBusy('a command', t0);
    expect(R.busyNow(t0 + R.STALE_BUSY_MS)).toEqual(['a command']);
    expect(R.busyNow(t0 + R.STALE_BUSY_MS + 1)).toEqual([]);
  });
});

describe('coming back the way it was', () => {
  it('a fresh marker says whether the main window was showing, and is used once', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-restart-'));
    try {
      expect(R.writeMarker(dir, { mainVisible: false }, 1000)).toBe(true);
      expect(R.consumeMarker(dir, 2000)).toEqual({ mainVisible: false });
      expect(existsSync(path.join(dir, R.MARKER_FILE))).toBe(false);
      expect(R.consumeMarker(dir, 2000)).toBe(null);
      R.writeMarker(dir, { mainVisible: true }, 1000);
      expect(R.consumeMarker(dir, 1000 + R.MARKER_FRESH_MS + 1)).toBe(null);   // stale: not ours
      writeFileSync(path.join(dir, R.MARKER_FILE), '{oops');
      expect(R.consumeMarker(dir, 1000)).toBe(null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('main.js starts quietly after an idle restart when the window had been hidden', () => {
    const m = readMain();
    expect(m).toMatch(/const _idleRestart = app\.isPackaged \? require\('\.\/lib\/updateRestart'\)\.consumeMarker\(app\.getPath\('userData'\)\) : null;/);
    expect(m).toMatch(/const _idleRestart = app\.isPackaged \? require/);
  });

  it('a signed-out start ignores the marker and shows onboarding', () => {
    const m = readMain();
    expect(m).toMatch(/const _quietAfterUpdate = _idleRestart != null && !_idleRestart\.mainVisible;/);
    expect(m).toMatch(/if \(\(isLoginLaunch \|\| _quietAfterUpdate\) && state\.mainWindow\) \{/);
    expect(m).toMatch(/\} else if \(!isLoginLaunch\) \{\s+windowManager\.createOnboardingWindow\(store\);/);
  });

  it('a meeting is busy from Record until its notes are safe, by what is in flight rather than a clock', () => {
    const mt = readFileSync(path.join(D, 'ipc/meeting.js'), 'utf8');
    expect(mt).toMatch(/if \(_recorder \|\| _stopping \|\| _starting > 0 \|\| _summarizing > 0 \|\| _pendingRetryBusy\) return true;/);
    expect(mt).toMatch(/_starting\+\+;\s+try \{ return await _meetingStart\(_event\); \} finally \{ _starting--; \}/);
    expect(mt).toMatch(/_summarizing\+\+;\s+try \{ return await _summarizeWithRetryInner\(result\); \} finally \{ _summarizing--; \}/);
  });

  it('every AI call main.js hands out is the counted one', () => {
    const m = readMain();
    for (const line of [
      'const transcribeAudioViaAPI = _trackAsync("a transcription", _transcribeRaw);',
      'const synthesizeSpeechViaAPI = _trackAsync("speech playback", _synthesizeRaw);',
      'const summarizeMeeting = _trackAsync("a meeting write-up", _summarizeMeetingRaw);',
      'const resummarizeMeeting = _trackAsync("a meeting write-up", _resummarizeMeetingRaw);',
      'const executeIntegrationAction = _trackAsync("an app action", _executeIntegrationActionRaw);',
      'const executeMcpToolCall = _trackAsync("an app action", _executeMcpToolCallRaw);',
    ]) expect(m).toContain(line);
    expect(m).toMatch(/const streamAICommand = _trackGen\("a command", _streamAICommandRaw\);/);
    expect(m).toMatch(/const streamQuickDot = _trackGen\("a QuickDot answer", _streamQuickDotRaw\);/);
    expect(m).toMatch(/const chatViaAPI = _trackAsync\("a chat request", _chatViaAPIRaw\);/);
    // …and _liveChat (the meeting's live chat) is taken from the counted one, after it.
    expect(m.indexOf('const _liveChat = streamAICommand;')).toBeGreaterThan(m.indexOf('const streamAICommand = _trackGen('));
  });
});

function readMain() { return readFileSync(path.join(D, 'main.js'), 'utf8'); }
