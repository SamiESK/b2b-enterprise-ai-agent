import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const ipc = readFileSync(path.join(DESKTOP, 'ipc', 'meeting.js'), 'utf8');

/**
 * A RECORDING ENDS WHEN THE MEETING DOES, OR WHEN THE MACHINE DOES.
 *
 * The app watcher stops when the meeting window goes; these cover what it
 * cannot see: everyone else left (the poller's roster), the call went silent
 * for a long time, the computer sleeps or shuts down. A locked screen is not
 * an ending. Every stop path clears the watch. Source pins: this needs a live
 * recorder and Electron's powerMonitor to run.
 */

describe('the meeting-end watch', () => {
  it('starts with the recording and is cleared on every way it ends', () => {
    expect(ipc).toContain('_startMeetingEndWatch();');
    expect(ipc.split('_stopMeetingEndWatch();').length - 1).toBeGreaterThanOrEqual(5);   // 4 stop paths + the watch's own exit
    for (const fn of ['async function _autoStopAndFinish(', "ipcMain.handle('meeting:stop'", 'async function abortRecording()']) {
      const i = ipc.indexOf(fn);
      expect(ipc.slice(i, i + 1600), fn).toContain('_stopMeetingEndWatch();');   // the manual stop has a long preamble
    }
  });

  it('stops when the roster has shown others and then only the user for two minutes', () => {
    expect(ipc).toContain('const END_ROSTER_S = 120;');
    expect(ipc).toMatch(/if \(others > 0\) \{ _rosterHadOthers = true; _rosterAloneSince = 0; \}/);
    expect(ipc).toContain("_autoStopAndFinish(`everyone else left the meeting (${END_ROSTER_S}s alone)`)");
    // a stale last sample (poller stalled) is not evidence of an empty room
    expect(ipc).toContain('(now - (last.wallMs || 0)) < 10000');
  });

  it('stops on fifteen minutes of silence, only after twenty minutes of meeting', () => {
    expect(ipc).toContain('const END_SILENCE_S = 15 * 60;');
    expect(ipc).toContain('const END_SILENCE_MIN_S = 20 * 60;');
    expect(ipc).toContain('_lastSegmentAt = Date.now();');   // fed by every live line
    expect(ipc).toContain("_autoStopAndFinish(`no speech for ${Math.round(END_SILENCE_S / 60)} minutes`)");
  });

  it('sleep, shutdown and a locked screen all stop the recording', () => {
    expect(ipc).toContain("pm.on('suspend', stopFor('the computer is going to sleep'));");
    expect(ipc).toContain("pm.on('shutdown', stopFor('the computer is shutting down'));");
    expect(ipc).toContain("pm.on('lock-screen', stopFor('the screen was locked'));");
    expect(ipc.indexOf('_installPowerWatch();')).toBeGreaterThan(ipc.indexOf('function register('));
  });
});
