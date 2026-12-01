import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// ── Four rows left the Settings → Assistant tab ─────────────────────────────
//
//   Trigger shortcut            a read-only echo; the binding is edited in
//                               Settings → General → Shortcuts, the one place.
//   Detect meetings             always on now.
//   Use Deepgram (Cloud)        meetings always transcribe on-device; cloud is
//                               only the automatic fallback for a machine whose
//                               bundled engine is missing.
//   Share anonymous usage stats always on now.
//
// Removing a toggle is not enough: an older install may hold `false` (or
// 'cloud') in its store from before, and a reader that still honours it
// would leave that user with a feature silently off and no switch to turn it
// back on. So each reader is pinned to IGNORE the stored value.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');

describe('the rows are gone from the Settings panel', () => {
  const html = read('overlay.html');
  const js = read('src', 'overlay', 'settings.js');

  it('no markup for the four controls', () => {
    for (const id of ['qmStripHotkeyDisplay', 'qmToggleMeetingDetect', 'qmToggleMeetingCloud', 'qmToggleTelemetry', 'qmLocalSetup']) {
      expect(html, id).not.toContain(`id="${id}"`);
    }
    for (const label of ['>Trigger shortcut<', '>Detect meetings<', '>Use Deepgram (Cloud)<', '>Share anonymous usage stats<']) {
      expect(html, label).not.toContain(label);
    }
  });

  it('the strip hotkey is still editable in General → Shortcuts', () => {
    expect(html).toContain('id="qmSetStripToggle"');
    expect(js).toContain("$('qmSetStripToggle').value = ss.stripHotkey || '';");
  });

  it('settings.js no longer wires or seeds them', () => {
    for (const s of ["wireToggle('qmToggleMeetingDetect'", "wireToggle('qmToggleMeetingCloud'", "wireToggle('qmToggleTelemetry'",
                     'qmStripHotkeyDisplay', 'meetingSttMode', 'meetingAutoDetect', 'telemetryEnabled', '_localSetupUI',
                     'meetingLocalSetupStatus', 'meetingPrepareLocal']) {
      expect(js, s).not.toContain(s);
    }
    expect(read('src', 'overlay', 'shortcut-recorder.js')).not.toContain('qmStripHotkeyDisplay');
    expect(read('src', 'overlay', 'help.js')).not.toContain('Settings → Assistant → Trigger shortcut');
    expect(read('css', 'overlay', '07-settings.css')).not.toContain('.qm-local-setup');
  });
});

describe('main ignores what the old toggles stored', () => {
  it('meeting detection: the poller is gated on sign-in only', () => {
    const src = read('ipc', 'meeting.js');
    const poller = src.slice(src.indexOf('function _startMeetingDetectPoller'), src.indexOf('function _stopMeetingDetectPoller'));
    expect(poller).toContain("if (!store.get('authUser')) return;");
    expect(poller).not.toContain('meetingAutoDetect');
  });

  it('transcription engine: pinned to local, never read from the store; the cloud fallback path stays', () => {
    const src = read('ipc', 'meeting.js');
    expect(src).toContain("const _sttMode = 'local';");
    expect(src).not.toMatch(/store\.get\(['"]meetingSttMode/);
    expect(src).toContain("_sttFallback = 'cloud';");
  });

  it('analytics: no opt-out read', () => {
    const src = read('lib', 'analytics.js');
    expect(src).toContain('function _optedOut() { return false; }');
    expect(src).not.toMatch(/get\(['"]telemetryEnabled['"]\)/);
  });

  it('settings IPC neither exposes nor persists the three keys, and the sync whitelist drops telemetryEnabled', () => {
    const src = read('ipc', 'settings.js');
    for (const k of ['meetingAutoDetect', 'meetingSttMode', 'telemetryEnabled']) {
      expect(src).not.toMatch(new RegExp(`store\\.(get|set)\\(["']${k}`));
      expect(src).not.toMatch(new RegExp(`settings\\.${k}\\b`));
    }
    const defaults = src.slice(src.indexOf('const USER_SETTINGS_DEFAULTS = {'), src.indexOf('\n};', src.indexOf('const USER_SETTINGS_DEFAULTS = {')));
    expect(defaults).not.toMatch(/^\s+telemetryEnabled:/m);
    expect(read('ipc', 'conversations.js')).not.toContain("'meetingAutoDetect'");
  });

  it('the renderer bridge for the one-time local setup is gone with its only caller', () => {
    const pre = read('preload.js');
    expect(pre).not.toContain('meetingLocalSetupStatus');
    expect(pre).not.toContain('meetingPrepareLocal');
    // the progress channel stays: the meetings view shows background setup progress itself
    expect(pre).toContain('onLocalSetupProgress');
  });
});
