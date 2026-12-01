import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

/**
 * THE BUNDLE IS OPENED AT RECORD AND CLOSED ON EVERY WAY A MEETING CAN END.
 *
 * lib/meetingDiagnostics.js is only useful if ipc/meeting.js actually opens a
 * bundle before the engine is chosen and finalizes it after each stop path —
 * a stop path without a finalize leaves a bundle with no meta.json, and the
 * "Report a problem" button then finds nothing for exactly the meeting that
 * went wrong. These are source assertions: the meeting IPC needs a live
 * recorder and Electron to run.
 */

const ipc = read('ipc/meeting.js');

describe('ipc/meeting.js opens the bundle at Record', () => {
  it('before the engine is chosen, with the console tapped', () => {
    const open = ipc.indexOf('_diag = createMeetingDiagnostics(');
    const engine = ipc.indexOf("const _sttMode = 'local';");
    expect(open).toBeGreaterThan(-1);
    expect(open).toBeLessThan(engine);
    expect(ipc).toContain('_diag.startCapture();');
  });

  it('records the engine that was actually chosen, and the permissions', () => {
    expect(ipc).toMatch(/_diag\.note\(\{ app: appContext \|\| null, mode: _sttMode, engine: _localEngine/);
    expect(ipc).toContain('permissionSnapshot().then(');
  });

  it('always hands the recorder the audio-retention hook — there is no setting', () => {
    expect(ipc).toContain('const retainFarEndAudio = _diag ? (pcmPath) => _diag && _diag.retainAudio(pcmPath) : null;');
    expect(ipc).not.toMatch(/meetingKeepAudio/);
    expect(ipc).toMatch(/_recorder\.start\(\{[^\n]*retainFarEndAudio \}\)/);
  });
});

describe('every stop path finalizes the bundle', () => {
  // Each `_recorder.stop()` (and the failed-start branch) must be followed, in
  // the same function, by a _finishDiagnostics call — count them.
  // `await _recorder.stop()` — the awaited form, so a comment that mentions the
  // call ("every `_recorder.stop()` site calls this first") is not counted.
  const stops = ipc.split('await _stopRecorder()').length - 1;   // every stop goes through the one helper
  it('there is one _finishDiagnostics for the failed start, the refused start, the abandoned bundle, plus each stop path', () => {
    const finishes = ipc.split('_finishDiagnostics(').length - 1 - 1;   // minus the definition
    // manual stop has THREE exits (summary failed / no segments / success) → +2;
    // failed start +1; refused start (model downloading) +1; a bundle left open
    // by an earlier refusal is closed before a new one opens +1
    expect(stops).toBeGreaterThanOrEqual(4);
    expect(finishes).toBe(stops + 1 + 2 + 2);
    expect(ipc).toContain("_finishDiagnostics(null, null, { refused: 'local_setup_in_progress' });");
    expect(ipc).toContain('if (_diag) _finishDiagnostics(null, null, { abandoned: true });');
  });

  it('the manual stop finalizes with the server meeting id on success', () => {
    const i = ipc.indexOf("ipcMain.handle('meeting:stop'");
    const body = ipc.slice(i, ipc.indexOf('return { success: true, ...result, summary: summaryResult', i));
    expect(body).toContain('_finishDiagnostics(result, summaryResult);');
    expect(body).toContain("_finishDiagnostics(result, null, { pendingSave: true });");
    expect(body).toContain("_finishDiagnostics(result, null, { noSegments: true });");
  });

  it('the finalize writes the label histogram, stats and meeting id, and attaches the observations', () => {
    const fn = ipc.slice(ipc.indexOf('function _finishDiagnostics('), ipc.indexOf('async function _autoStopAndFinish('));
    expect(fn).toContain('labels: labelHistogram(segs)');
    expect(fn).toContain('meetingId: summaryResult?.id || null');
    expect(fn).toContain('d.attach(OBS_FILE, _lastObsArtifact)');
    expect(fn).toContain('stats: result?.stats || null');
    expect(fn).toMatch(/try \{[\s\S]*\} catch \(e\) \{\s*console\.warn/);   // never throws into the stop path
  });

  it('the poller stop records the observations artifact for the finalize', () => {
    expect(ipc).toContain('if (s && s.artifactPath) _lastObsArtifact = s.artifactPath;');
  });
});

describe('the far-end audio', () => {
  const lms = read('lib/localMeetingStream.js');
  it('is offered to the bundle before it is deleted, and deleted otherwise', () => {
    const fin = lms.slice(lms.indexOf('kept = this._retainFarEndAudio(pcmPath) === true'), lms.indexOf('_runDiarizeSidecar(pcmPath, models, onSpawn, kind'));
    expect(fin).toContain('else { try { fs.unlinkSync(pcmPath); } catch {} }');
    expect(lms).toContain("this._retainFarEndAudio = typeof opts.retainFarEndAudio === 'function' ? opts.retainFarEndAudio : null;");
  });
});

describe('the user-facing surface', () => {
  // "Report a problem — why is it opening a file manager? Shouldn't it just
  // take the user to the help desk to submit a ticket?" It does now: the
  // help desk's ticket form, filled in with which meeting it is. The bundle
  // export stays in main (for when support asks for it), off this button.
  it('Report a problem opens the help desk ticket form, filled in with the meeting', () => {
    const html = read('overlay.html');
    expect(html).toContain('id="mtgReportBtn"');
    const mt = read('src/overlay/meetings.js');
    const at = mt.indexOf("$('mtgReportBtn')?.addEventListener('click'");
    const handler = mt.slice(at, mt.indexOf('});', at));
    expect(handler).toContain("switchView('helpView');");
    expect(handler).toContain('openTicket({');
    expect(handler).toContain('— Meeting ID: ${m.id}');
    expect(handler).not.toContain('meetingExportDiagnostics');
    expect(mt).toContain("import { openTicket } from './help.js';");
    expect(read('src/overlay/help.js')).toMatch(/export function openTicket\(\{ cat = 'bug', subject = '', description = '' \} = \{\}\) \{/);
    expect(read('preload.js')).toContain("meetingExportDiagnostics:  (id, startedAt) => ipcRenderer.invoke('meeting:export-diagnostics', { id, startedAt })");
    expect(ipc).toContain("ipcMain.handle('meeting:export-diagnostics'");
    expect(ipc).toContain('shell.showItemInFolder(shown)');
  });

  it('audio retention is not a customer setting: no toggle, no stored key, anywhere', () => {
    for (const rel of ['src/overlay/settings.js', 'overlay.html', 'ipc/settings.js', 'ipc/meeting.js']) {
      expect(read(rel), rel).not.toMatch(/meetingKeepAudio|qmToggleMeetingKeepAudio|Keep meeting audio/);
    }
  });

  it('bundles are pruned on a timer after register, never on the startup path', () => {
    const i = ipc.indexOf('pruneDiagnostics(require');
    expect(i).toBeGreaterThan(ipc.indexOf('function register('));
    expect(ipc.slice(i - 200, i)).toContain('setTimeout(');
  });
});
