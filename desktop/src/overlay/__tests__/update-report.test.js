import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

/**
 * How a company's app's update stands rides on every request (x-qm-update), so
 * its admins can see whose app keeps failing to update (ADR 0037 addendum
 * 2026-11-06, phase 3). The real ipc/updater.js, registered on a stand-in for
 * electron-updater's autoUpdater, reports each state through apiClient's
 * setClientInfo; and main.js hands it over only in a company's app.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);

function fakeUpdater({ download }) {
  const u = new EventEmitter();
  u.checkForUpdates = vi.fn(async () => null);
  u.downloadUpdate = vi.fn(download);
  u.setFeedURL = vi.fn();
  return u;
}

function registerOn(autoUpdater, opts) {
  const userData = mkdtempSync(path.join(os.tmpdir(), 'qm-upd-'));
  const set = (id, exports) => { const f = req.resolve(id, { paths: [D] }); req.cache[f] = { id: f, filename: f, loaded: true, exports }; return f; };
  const keys = [
    set('electron', {
      app: { isPackaged: true, on: vi.fn(), getPath: () => userData, getVersion: () => '1.0.15' },
      ipcMain: { handle: () => {} },
      powerMonitor: { getSystemIdleTime: () => 0, getSystemIdleState: () => 'active' },
    }),
    set('electron-updater', { autoUpdater }),
    set(path.join(D, 'lib/appState.js'), { mainWindow: null }),
    set(path.join(D, 'ipc/meeting.js'), { meetingBusy: () => false }),
  ];
  const file = path.join(D, 'ipc/updater.js');
  delete req.cache[file];
  req(file).register(opts);
  return () => { for (const k of [...keys, file]) delete req.cache[k]; rmSync(userData, { recursive: true, force: true }); };
}

const tick = () => new Promise((r) => setImmediate(r));

let cleanup = null;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });   // register()'s checks never fire
  for (const m of ['log', 'info', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { if (cleanup) cleanup(); cleanup = null; vi.useRealTimers(); vi.restoreAllMocks(); });

describe('the updater says how the update stands', () => {
  it('nothing new, then a download, then downloaded', async () => {
    const setClientInfo = vi.fn();
    const u = fakeUpdater({ download: async () => [] });
    cleanup = registerOn(u, { setClientInfo });
    u.emit('update-not-available', {});
    u.emit('update-available', { version: '1.0.16' });
    await tick();
    u.emit('update-downloaded', { version: '1.0.16' });
    expect(setClientInfo.mock.calls.map((c) => c[0])).toEqual([
      { update: 'none' }, { update: 'downloading:1.0.16' }, { update: 'downloaded:1.0.16' },
    ]);
  });

  it('a download that fails is reported as failed, with its version', async () => {
    const setClientInfo = vi.fn();
    const u = fakeUpdater({ download: async () => { throw new Error('signature check timed out'); } });
    cleanup = registerOn(u, { setClientInfo });
    u.emit('update-available', { version: '1.0.16' });
    await tick(); await tick();
    expect(setClientInfo.mock.calls.map((c) => c[0])).toEqual([{ update: 'downloading:1.0.16' }, { update: 'failed:1.0.16' }]);
  });

  it('a report that throws never touches the update itself', async () => {
    const u = fakeUpdater({ download: async () => [] });
    cleanup = registerOn(u, { setClientInfo: () => { throw new Error('boom'); } });
    expect(() => u.emit('update-available', { version: '1.0.16' })).not.toThrow();
    await tick();
    expect(u.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(() => u.emit('update-downloaded', { version: '1.0.16' })).not.toThrow();
  });

  it('with no reporter (QuickMind\'s own app) the update runs as before', async () => {
    const u = fakeUpdater({ download: async () => [] });
    cleanup = registerOn(u, {});
    u.emit('update-available', { version: '1.0.16' });
    await tick();
    expect(u.downloadUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('main.js', () => {
  const main = readFileSync(path.join(D, 'main.js'), 'utf8');
  it('says which app it is only in a company\'s app', () => {
    const lines = main.split('\n').filter((l) => /setClientInfo/.test(l));
    expect(lines.length).toBe(2);
    expect(lines[0]).toMatch(/^\s*if \(brand\.isEnterprise\(\)\) require\(path\.join\(serverPath, "apiClient"\)\)\.setClientInfo\(\{ version: app\.getVersion\(\), platform: process\.platform \}\);/);
    expect(lines[1]).toMatch(/setClientInfo: brand\.isEnterprise\(\) \? require\(path\.join\(serverPath, "apiClient"\)\)\.setClientInfo : null/);
  });
});
