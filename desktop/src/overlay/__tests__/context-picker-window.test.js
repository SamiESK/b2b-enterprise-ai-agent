import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The + menu's window as the app builds it is lib/contextPickerWindow.js, so
// the probe (scripts/context-picker-reopen-probe.js, run on real Windows and
// Mac desktops by .github/workflows/context-picker-reopen-probe.yml) opens the
// very same window. It found the + menu freezing in a company's app
// (brand-preload-settles.test.js): keep the app, the probe and the workflow on
// one window and on the case that froze.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require_ = createRequire(import.meta.url);
const W = require_('../../../lib/contextPickerWindow.js');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

describe('the + menu window', () => {
  it('hidden at first, never takes focus, an isolated page with its own preload', () => {
    const o = W.options({ platform: 'win32' });
    expect(o).toMatchObject({ show: false, focusable: false, frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true, minimizable: false, maximizable: false });
    expect(o.webPreferences).toMatchObject({ contextIsolation: true, nodeIntegration: false });
    expect(existsSync(o.webPreferences.preload)).toBe(true);
    expect(path.basename(o.webPreferences.preload)).toBe('preload-context-picker.js');
    expect([o.width, o.height]).toEqual([W.PICKER_W, W.DEFAULT_H]);
  });

  it('a panel with the main window\'s material and a shadow on a Mac only', () => {
    const mac = W.options({ platform: 'darwin', material: { vibrancy: 'hud', visualEffectState: 'active' } });
    expect(mac).toMatchObject({ type: 'panel', vibrancy: 'hud', visualEffectState: 'active', hasShadow: true });
    const win = W.options({ platform: 'win32', material: { vibrancy: 'hud' } });
    expect(win.type).toBeUndefined();
    expect(win.vibrancy).toBeUndefined();
    expect(win.hasShadow).toBe(false);
  });
});

describe('the app and the probe open this window', () => {
  it('ipc/contextPicker.js builds its one window from it', () => {
    const src = read('ipc/contextPicker.js');
    expect(src.match(/new BrowserWindow\(/g)).toHaveLength(1);
    expect(src).toContain("new BrowserWindow(require('../lib/contextPickerWindow').options({ material: liquidGlass.popupMaterialOptions() }))");
  });

  it('the probe opens it, with the brand script loaded as main.js loads it in a company\'s app', () => {
    const probe = read('scripts/context-picker-reopen-probe.js');
    expect(probe).toContain("new BrowserWindow(require('../lib/contextPickerWindow').options(");
    expect(probe).toContain("session.defaultSession.registerPreloadScript({ type: 'frame', filePath: BRAND_FILE })");
    expect(read('main.js')).toContain('session.defaultSession.registerPreloadScript({ type: "frame", filePath: file });');
    // The row that froze it: a short tab title gets its site added.
    expect(probe).toContain("['QuickMind Admin', 'https://tryquickmind.com/admin.html']");
  });

  it('the workflow runs a company\'s app and QuickMind\'s without forgiving a failure', () => {
    const wf = read('../.github/workflows/context-picker-reopen-probe.yml');
    const steps = wf.split(/\n\s*- name: /).slice(1);
    const step = (name) => steps.find((s) => s.startsWith(name));
    for (const name of ["A company's app\n", "QuickMind's app\n"]) {
      expect(step(name), name).toBeTruthy();
      expect(step(name)).not.toMatch(/continue-on-error:\s*true/);
    }
    expect(step("A company's app\n")).toMatch(/CP_PROBE_APP: company/);
    expect(step("QuickMind's app\n")).toMatch(/CP_PROBE_APP: quickmind/);
    expect(wf).toContain("- 'desktop/brand-preload.js'");
  });
});
