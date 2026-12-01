// @vitest-environment node
/**
 * The open-apps list does not wait for icons (lib/openAppIcons.js,
 * ipc/strip.js _fillOpenAppIcons).
 *
 * After a launch or an update nothing is cached, and the context picker's list
 * of open apps used to answer only once every app's icon was resolved — some
 * through AppleScript, three at a time — so the apps, and the browser tabs
 * that wait for the list, sat behind every icon. The list goes out now with
 * the icons it has; the rest land behind it, are saved to disk (they were
 * memory-only, so every launch did them all again), and reach the open picker.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.join(D, ...p), 'utf8');
const { fillMissingIcons } = require(path.join(D, 'lib', 'openAppIcons.js'));

describe('fillMissingIcons', () => {
  it('resolves each missing icon once, saves it and reports it; rows that have one are left alone', async () => {
    const rows = [
      { iconPath: '/A.app', iconDataUrl: 'data:a' },
      { iconPath: '/B.app', iconDataUrl: null },
      { iconPath: '/B.app', iconDataUrl: null },     // the same app twice: one lookup
      { iconPath: '/C.app', iconDataUrl: null },     // no icon to be had
      { iconPath: null, iconDataUrl: null },
    ];
    const resolve = vi.fn(async (p) => (p === '/B.app' ? { dataUrl: 'data:b' } : null));
    const persist = vi.fn();
    const onIcon = vi.fn();
    expect(await fillMissingIcons(rows, { resolve, persist, onIcon })).toBe(1);
    expect(resolve.mock.calls.map((c) => c[0]).sort()).toEqual(['/B.app', '/C.app']);
    expect(persist).toHaveBeenCalledWith('/B.app', 'data:b');
    expect(onIcon).toHaveBeenCalledWith('/B.app', 'data:b');
    expect(onIcon).toHaveBeenCalledTimes(1);
  });

  it('an icon later found to be the system\'s stand-in is taken back (null → letter tile)', async () => {
    const onIcon = vi.fn();
    await fillMissingIcons([{ iconPath: '/B.app' }], {
      resolve: async () => ({ dataUrl: 'data:square' }), persist() {}, onIcon, takeStale: () => ['/B.app', '/D.app'],
    });
    expect(onIcon.mock.calls).toEqual([['/B.app', 'data:square'], ['/B.app', null], ['/D.app', null]]);
  });

  it('a lookup that throws, or a closed window, costs nothing else', async () => {
    const onIcon = vi.fn(() => { throw new Error('window gone'); });
    const n = await fillMissingIcons([{ iconPath: '/X.app' }, { iconPath: '/Y.app' }], {
      resolve: async (p) => { if (p === '/X.app') throw new Error('osascript'); return { dataUrl: 'data:y' }; },
      persist() { throw new Error('disk full'); },
      onIcon,
    });
    expect(n).toBe(1);
    expect(onIcon).toHaveBeenCalledWith('/Y.app', 'data:y');
  });
});

describe('the wiring in ipc/strip.js', () => {
  const S = read('ipc', 'strip.js');
  const en = S.slice(S.indexOf('const _enumerateOpenApps = '), S.indexOf("if (process.platform !== 'win32') return resolve([]);"));

  it('the macOS list answers with the icons it has and leaves the rest to _fillOpenAppIcons', () => {
    expect(en.length).toBeGreaterThan(0);
    expect(en).not.toMatch(/await resolveMacAppIcon/);
    expect(en).not.toMatch(/await Promise\.all\(\s*macApps\.map/);
    expect(en).toMatch(/const iconDataUrl = \(iconPath && state\._appIconCache\[iconPath\]\) \|\| null;/);
    expect(en.indexOf('_fillOpenAppIcons(appsWithIcons);')).toBeGreaterThan(-1);
    expect(en.indexOf('_fillOpenAppIcons(appsWithIcons);')).toBeLessThan(en.indexOf('return resolve(appsWithIcons);'));
  });

  it('landed icons are saved to disk, patched into the list, and sent to the open picker', () => {
    const f = S.slice(S.indexOf('function _fillOpenAppIcons(rows)'), S.indexOf('function _refreshOpenAppsCache()'));
    expect(f).toContain("require('../lib/openAppIcons').fillMissingIcons(rows, {");
    expect(f).toContain('persist: (iconPath, dataUrl) => ft.persistIcon(iconPath, dataUrl),');
    expect(f).toContain('ft.dropStaleIcons(s)');
    expect(f).toContain('for (const r of rows) if (r.iconPath === iconPath) r.iconDataUrl = dataUrl;');
    expect(f).toContain("w.webContents.send('ctx:app-icon', { iconPath, iconDataUrl: dataUrl });");
    const ft = read('lib', 'focusTracker.js');
    const exp = ft.slice(ft.indexOf('module.exports = {'));
    expect(exp).toMatch(/\bpersistIcon,/);
    expect(exp).toMatch(/dropStaleIcons: _dropStaleIcons,/);
  });

  it('the picker hears it', () => {
    expect(read('preload-context-picker.js')).toContain("onAppIcon:               (cb) => ipcRenderer.on('ctx:app-icon', (_e, data) => cb(data)),");
    expect(read('context-picker.js')).toContain('if (API.onAppIcon) API.onAppIcon(landAppIcon);');
  });
});
