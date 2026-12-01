// @vitest-environment node
/**
 * The offer to switch on "Allow JavaScript from Apple Events", RUN (2026-10-26:
 * "EVERY time I open Chrome even though it's enabled, it will ALWAYS ask for
 * it").
 *
 * The focus tracker calls offerJsAeIfOff each time Chrome comes forward. It
 * asked whenever the probe was not a clean "on" — and the commonest such
 * answer is a Chrome that has just opened: the front tab is the New Tab page,
 * where Chrome will not run a page script even with the setting on, or the
 * window is not up and the probe times out. Here the real module runs with
 * `electron` and `child_process.exec` replaced, so osascript answers as Chrome
 * would, and the dialog is counted.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const R = (rel) => require_.resolve(path.join(D, rel));
const fresh = (rel) => { const id = R(rel); delete require_.cache[id]; return require_(id); };

let userData;
const dialog = { showMessageBox: vi.fn() };
const E = { app: { getPath: () => userData, focus() {} }, dialog };
const EID = require_.resolve('electron', { paths: [D] });
require_.cache[EID] = { id: EID, filename: EID, loaded: true, exports: E };

const cp = require_('child_process');
const realExec = cp.exec;
const realPlatform = process.platform;
const setPlatform = (p) => Object.defineProperty(process, 'platform', { value: p, configurable: true });

// What Chrome answers the probe ("execute active tab of front window javascript").
const OFF = 'QMERR:Google Chrome got an error: Executing JavaScript through AppleScript is turned off. To turn it on, from the menu bar, go to View > Developer > Allow JavaScript from Apple Events.';
const ANSWERS = {
  on: { out: 'OK:1' },
  off: { out: OFF },
  newTab: { out: 'QMERR:Google Chrome got an error: Can’t make some data into the expected type.' },
  noWindow: { out: 'QMERR:Google Chrome got an error: Can’t get window 1. Invalid index.' },
  noAutomation: { out: 'QMERR:Not authorized to send Apple events to Google Chrome. (-1743)' },
  timeout: { err: Object.assign(new Error('Command failed'), { killed: true }) },
};

let logs;
function load(answer) {
  cp.exec = (cmd, opts, cb) => {
    const a = ANSWERS[answer];
    setImmediate(() => cb(a.err || null, a.out || ''));
    return {};
  };
  return fresh('lib/macCapture.js');
}

beforeEach(() => {
  userData = mkdtempSync(path.join(os.tmpdir(), 'qm-jsae-'));
  dialog.showMessageBox.mockReset();
  dialog.showMessageBox.mockResolvedValue({ response: 1 });   // "Not Now"
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => logs.push(a.join(' ')));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  setPlatform('darwin');
});
afterEach(() => { cp.exec = realExec; vi.restoreAllMocks(); setPlatform(realPlatform); });

describe('the offer when Chrome comes forward', () => {
  it('asks only when Chrome itself says the setting is off', async () => {
    const mc = load('off');
    expect(await mc.offerJsAeIfOff('Google Chrome')).toBe(false);
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
    expect(logs.join('\n')).toMatch(/frontmost with JS-from-AE OFF — offering enable \(proactive\)/);
  });

  it('stays silent when the setting is on', async () => {
    const mc = load('on');
    expect(await mc.offerJsAeIfOff('Google Chrome')).toBe(true);
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  for (const answer of ['newTab', 'noWindow', 'noAutomation', 'timeout']) {
    it(`does NOT ask when the probe could not tell (${answer})`, async () => {
      const mc = load(answer);
      expect(await mc.offerJsAeIfOff('Google Chrome')).toBe(false);
      expect(dialog.showMessageBox).not.toHaveBeenCalled();
      expect(logs.join('\n')).toMatch(/probe inconclusive \(unknown: [^)]+\) — not asking/);
    });
  }

  it('the log says why it could not tell', async () => {
    let mc = load('noAutomation');
    await mc.offerJsAeIfOff('Google Chrome');
    expect(logs.join('\n')).toMatch(/inconclusive \(unknown: macOS Automation does not let QuickMind control it\)/);
    logs.length = 0;
    mc = load('timeout');
    await mc.offerJsAeIfOff('Google Chrome');
    expect(logs.join('\n')).toMatch(/inconclusive \(unknown: no answer in 4 s\)/);
  });

  it('a missing Automation grant is never read as "JavaScript is off", on the command path either', async () => {
    // "Not authorized to send Apple events" matches the off pattern's
    // "Apple Events"; it is checked first everywhere now.
    const mc = load('noAutomation');
    expect(await mc.ensureChromeJSFromAE('Google Chrome')).toBe(false);
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(logs.join('\n')).toMatch(/probe inconclusive \(unknown\) — not prompting/);
  });

  it('says an inconclusive probe once, not on every switch into Chrome', async () => {
    const mc = load('newTab');
    for (let i = 0; i < 4; i++) await mc.offerJsAeIfOff('Google Chrome');
    expect(logs.filter((l) => /probe inconclusive/.test(l))).toHaveLength(1);
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it('a profile that really has it off is still asked after an inconclusive start', async () => {
    const mc = load('newTab');
    await mc.offerJsAeIfOff('Google Chrome');   // Chrome just opened: the New Tab page
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    cp.exec = (cmd, opts, cb) => { setImmediate(() => cb(null, OFF)); return {}; };
    // The module captured exec at load; reload with the new answer, as a later
    // switch into Chrome on a real page would see it.
    const mc2 = fresh('lib/macCapture.js');
    await mc2.offerJsAeIfOff('Google Chrome');
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
  });

  it('"Don\'t Ask Again" still holds, and Safari is never asked about here', async () => {
    const mc = load('off');
    writeFileSync(path.join(userData, '.qm-jsae-prompt-optout'), '1');
    expect(await mc.offerJsAeIfOff('Google Chrome')).toBe(false);
    expect(await mc.offerJsAeIfOff('Safari')).toBe(false);
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });
});
