/**
 * Back to QuickMind once a permission lands (2026-10-23): "after I drag and
 * drop it and it's enabled, can we automatically close System Settings to
 * continue with QuickMind?"
 *
 * lib/settingsPane.js notes whether QuickMind launched System Settings and
 * closes only that one; ipc/auth.js `permissions:done` takes the drag helper
 * down, closes it, and brings back the window that asked. Setup and the
 * Finish setup list call it the moment their step turns on
 * (permissions-setup.test.js, setup-checklist.test.js).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const pane = require(path.join(D, 'lib/settingsPane.js'));

describe('only the System Settings QuickMind launched', () => {
  it('reads ps’s elapsed time', () => {
    expect(pane.parseEtime('05:03')).toBe(303);
    expect(pane.parseEtime('1:02:03\n')).toBe(3723);
    expect(pane.parseEtime('2-01:00:00')).toBe(2 * 86400 + 3600);
    expect(pane.parseEtime('')).toBe(null);
    expect(pane.parseEtime('soon')).toBe(null);
  });

  it('a process that started after we launched it is ours; one already running is not', () => {
    const launchedAt = 1_000_000_000_000;
    const now = launchedAt + 60_000;   // a minute later
    expect(pane.startedSince(launchedAt, 58, now)).toBe(true);    // started 2 s after we asked
    expect(pane.startedSince(launchedAt, 61, now)).toBe(true);    // 1 s before: LaunchServices slack
    expect(pane.startedSince(launchedAt, 600, now)).toBe(false);  // open for ten minutes: the user's
    expect(pane.startedSince(0, 58, now)).toBe(false);            // we never launched one
    expect(pane.startedSince(launchedAt, null, now)).toBe(false); // can't tell: leave it
  });

  it('notes the launch before opening, and closes with a signal, never an Apple event', () => {
    const src = read('lib/settingsPane.js');
    const open = src.slice(src.indexOf('function openPrivacyPane('), src.indexOf('module.exports'));
    expect(open.indexOf('if (!_oursStill()) _launchedAt = _settingsPids().length === 0 ? Date.now() : 0;')).toBeLessThan(open.indexOf("execFile('/usr/bin/open'"));
    const close = src.slice(src.indexOf('function closeSettingsIfOurs('), src.indexOf('function openPrivacyPane('));
    expect(close).toMatch(/if \(!startedSince\(launchedAt, _ageSeconds\(pid\)\)\) continue;/);
    expect(close).toMatch(/process\.kill\(pid, 'SIGTERM'\)/);
    // `quit app "System Settings"` would ask the user to allow controlling it
    expect(src.replace(/^\s*\/\/.*$/gm, '')).not.toMatch(/osascript|quit app/);
    expect(src).toMatch(/const SETTINGS_PROCESSES = \['System Settings', 'System Preferences'\];/);
  });
});

describe('permissions:done', () => {
  it('takes the helper down, closes Settings if ours, and brings back the window that asked', () => {
    const auth = read('ipc/auth.js');
    const h = auth.slice(auth.indexOf('ipcMain.handle("permissions:done"'), auth.indexOf('ipcMain.handle("relaunch-app"'));
    expect(h).toMatch(/if \(process\.platform !== 'darwin'\) return false;/);
    expect(h).toContain("require('../lib/permissionCoach').hidePermissionCoach()");
    expect(h).toContain("closed = require('../lib/settingsPane').closeSettingsIfOurs()");
    expect(h).toMatch(/BrowserWindow\.fromWebContents\(e\.sender\)/);
    expect(h).toMatch(/w\.show\(\); w\.focus\(\);/);
    expect(h).toContain('app.focus({ steal: true })');
    expect(read('preload.js')).toMatch(/permissionsDone: \(kind\) => ipcRenderer\.invoke\("permissions:done", kind\)/);
  });

  it('setup calls it when a step turns on, and from “I’ve turned it on”', () => {
    const ob = read('onboarding.js');
    const grant = ob.slice(ob.indexOf('  function grant(key, { quiet = false } = {}) {'), ob.indexOf('  async function check('));
    expect(grant.indexOf("quietly(() => API.permissionsDone?.(key));")).toBeGreaterThan(grant.indexOf('if (quiet || steps[cur] !== key || movingOn) return;'));
    expect(ob).toMatch(/I’ve turned it on', \(\) => \{ on\.screen = true; screenOnReopen = true; quietly\(\(\) => API\.permissionsDone\?\.\('screen'\)\);/);
  });
});
