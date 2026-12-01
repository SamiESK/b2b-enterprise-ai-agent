// @vitest-environment node
/**
 * The open apps, read without asking any of them (lib/macOpenApps.js).
 *
 * 2026-10-27: "why does this section here take so long to pull all the tabs
 * and opens application after a boot or update?" The context picker's list
 * came from one System Events script that asked every app for its focused
 * window; one app that does not answer (a Catalyst app on macOS 26 stalls
 * System Events on a single call) held the script to its 6 s cap, and the
 * answer was no apps at all — and no browser tabs, which wait for this list.
 *
 * Here the pure rules run on rows shaped like the real ones (NSWorkspace's
 * apps, the on-screen window list front to back), the script is checked to
 * carry exactly those rules, and getOpenAppsMac is run with the new list
 * answering, then failing, to prove System Events is only the fallback.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const R = (rel) => require_.resolve(path.join(D, rel));
const fresh = (rel) => { const id = R(rel); delete require_.cache[id]; return require_(id); };

const EID = require_.resolve('electron', { paths: [D] });
require_.cache[EID] = { id: EID, filename: EID, loaded: true, exports: { app: { getPath: () => '/tmp' } } };

const OA = require_(R('lib/macOpenApps.js'));
const { MIN_AREA } = require_(R('lib/macWindowProbe.js'));
const { listOpen, pathOf } = OA._pure;

const win = (pid, w, h, name, layer = 0) => ({
  kCGWindowOwnerPID: pid, kCGWindowLayer: layer, kCGWindowName: name,
  kCGWindowBounds: { X: 0, Y: 0, Width: w, Height: h },
});

describe('which apps, with which titles', () => {
  const APPS = [
    { name: 'Google Chrome', path: '/Applications/Google Chrome.app', pid: 11, policy: 0 },
    { name: '‎WhatsApp', path: '/Applications/WhatsApp.app', pid: 12, policy: 0 },
    { name: 'Notes', path: '/System/Applications/Notes.app', pid: 13, policy: 0 },     // no window up
    { name: 'Bartender', path: '/Applications/Bartender.app', pid: 14, policy: 1 },     // menu-bar app, nothing open
    { name: 'Raycast', path: '/Applications/Raycast.app', pid: 15, policy: 1 },        // menu-bar app WITH a window
    { name: 'cloudd', path: '', exe: '/System/Library/cloudd', pid: 16, policy: 2 },     // background only
    { name: 'gdb-helper', path: '', exe: '/usr/local/bin/gdb-helper', pid: 17, policy: 0 },
    { name: '', path: '/Applications/Nameless.app', pid: 18, policy: 0 },
  ];
  const ROWS = [
    win(11, 300, 40, 'QuickMind is sharing your screen'),   // the share bar, in front — too small
    win(11, 1400, 900, 'Inbox (3) — Gmail'),
    win(11, 1400, 900, 'Older Chrome window'),
    win(12, 1200, 791, 'WhatsApp'),
    win(15, 750, 470, 'Raycast'),
    win(99, 800, 600, 'menu', 25),                          // not a normal window
  ];

  it('the Dock\'s apps always; a menu-bar app only with a window up; background-only never', () => {
    const names = listOpen(APPS, ROWS, MIN_AREA).map((a) => a.name);
    expect(names).toEqual(['Google Chrome', 'WhatsApp', 'Notes', 'Raycast', 'gdb-helper']);
  });

  it('the title is the front NORMAL window\'s — not a share bar floating over it', () => {
    const byName = Object.fromEntries(listOpen(APPS, ROWS, MIN_AREA).map((a) => [a.name, a]));
    expect(byName['Google Chrome'].title).toBe('Inbox (3) — Gmail');
    expect(byName.WhatsApp.title).toBe('WhatsApp');
    expect(byName.Notes.title).toBe('');   // no window: the row is the app's name
  });

  it('names are compared and written alike: WhatsApp\'s invisible mark is gone', () => {
    expect(listOpen(APPS, ROWS, MIN_AREA).some((a) => a.name === 'WhatsApp')).toBe(true);
  });

  it('paths are written as System Events writes them, so picker ids match the focus tracker\'s chips', () => {
    // focusTracker.macRegularId(exePath) is the id; its exePath comes from
    // System Events' "POSIX path of file of" — a bundle's ends in "/".
    expect(pathOf({ path: '/Applications/Google Chrome.app' })).toBe('/Applications/Google Chrome.app/');
    expect(pathOf({ path: '', exe: '/usr/local/bin/gdb-helper' })).toBe('/usr/local/bin/gdb-helper');
    expect(pathOf({ name: 'Mystery' })).toBe('Mystery');
  });

  it('with no Screen Recording grant (no window titles) every app is still listed', () => {
    const untitled = ROWS.map((r) => ({ ...r, kCGWindowName: undefined }));
    const out = listOpen(APPS, untitled, MIN_AREA);
    expect(out.map((a) => a.name)).toEqual(['Google Chrome', 'WhatsApp', 'Notes', 'Raycast', 'gdb-helper']);
    expect(out.every((a) => a.title === '')).toBe(true);
  });
});

describe('the script', () => {
  it('runs the same rules, reads the list through the macOS 26 ladder, and asks no app anything', () => {
    expect(OA.SCRIPT).toContain(OA.PURE_JS);
    expect(OA.SCRIPT).toContain('function rows(list)');
    expect(OA.SCRIPT).toContain('$.NSWorkspace.sharedWorkspace.runningApplications');
    expect(OA.SCRIPT).toContain('$.CGWindowListCopyWindowInfo(17, 0)');
    // No Apple Event to any app, and none to System Events (code, not comments).
    const code = OA.SCRIPT.replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/System Events|Application\(|AXUIElement/);
  });

  it('its answer is read defensively', () => {
    expect(OA.parseAnswer('')).toBe(null);
    expect(OA.parseAnswer('QMERR:boom')).toBe(null);
    expect(OA.parseAnswer('{"apps":[{"name":"Slack","path":"/Applications/Slack.app/","title":"general"},{"name":""},null]}'))
      .toEqual({ how: '', running: 0, apps: [{ name: 'Slack', path: '/Applications/Slack.app/', title: 'general' }] });
  });

  it('runs osascript with an argv array (no shell) and a short cap', async () => {
    const real = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    try {
      const exec = vi.fn((file, args, opts, cb) => cb(null, JSON.stringify({ how: 'cfarray', running: 40, apps: [{ name: 'Slack', path: '/Applications/Slack.app/', title: '' }] })));
      const r = await OA.listOpenAppsMac({ exec });
      expect(exec).toHaveBeenCalledTimes(1);
      const [file, args, opts] = exec.mock.calls[0];
      expect(file).toBe('/usr/bin/osascript');
      expect(args.slice(0, 2)).toEqual(['-l', 'JavaScript']);
      expect(args[4]).toBe(String(MIN_AREA));
      expect(opts.timeout).toBeLessThanOrEqual(3000);
      expect(r).toMatchObject({ how: 'cfarray', running: 40, apps: [{ name: 'Slack' }] });
      const failed = await OA.listOpenAppsMac({ exec: (f, a, o, cb) => cb(new Error('killed')) });
      expect(failed).toBe(null);
    } finally {
      Object.defineProperty(process, 'platform', { value: real, configurable: true });
    }
  });
});

describe('getOpenAppsMac: the new list first, System Events only when it cannot answer', () => {
  const cp = require_('child_process');
  const realExec = cp.exec;
  const realPlatform = process.platform;
  let asked;

  beforeEach(() => {
    asked = 0;
    // The System Events script, as it would answer (name, path, title per line).
    cp.exec = (cmd, opts, cb) => { asked++; setImmediate(() => cb(null, 'Notes\t/System/Applications/Notes.app/\tGroceries\nQuickMind\t/Applications/QuickMind.app/\t\n')); return {}; };
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    cp.exec = realExec;
    vi.restoreAllMocks();
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  });

  it('answers from the workspace list without running the System Events script', async () => {
    vi.spyOn(OA, 'listOpenAppsMac').mockResolvedValue({
      how: 'cfarray', running: 30, ms: 180,
      apps: [
        { name: 'Slack', path: '/Applications/Slack.app/', title: 'general' },
        { name: 'Finder', path: '/System/Library/CoreServices/Finder.app/', title: '' },
        { name: 'QuickMind', path: '/Applications/QuickMind.app/', title: '' },
      ],
    });
    const MC = fresh('lib/macCapture.js');
    expect(await MC.getOpenAppsMac()).toEqual([
      { appName: 'Slack', exePath: '/Applications/Slack.app/', name: 'Slack', title: 'general' },
    ]);
    expect(asked).toBe(0);
  });

  it('falls back to System Events when the workspace list cannot be read', async () => {
    vi.spyOn(OA, 'listOpenAppsMac').mockResolvedValue(null);
    const MC = fresh('lib/macCapture.js');
    expect(await MC.getOpenAppsMac()).toEqual([
      { appName: 'Notes', exePath: '/System/Applications/Notes.app/', name: 'Notes', title: 'Groceries' },
    ]);
    expect(asked).toBe(1);
  });
});
