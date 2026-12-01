import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

/**
 * A MODHS tester's PC (2026-11-06): the 1.0.14 update downloaded in full, then
 * "failed" and was thrown away, twice in one morning, 374 MB each time.
 * electron-updater asks PowerShell for the installer's Authenticode signature
 * (Get-AuthenticodeSignature) and gives the answer 20 seconds, a number in its
 * code. Windows took 22.2 and 21.8 s there (13 to 19 s on earlier updates; 27
 * to 38 s by hand). The signature itself was valid.
 *
 * The check below is the real chain: ipc/updater.js, electron-updater's own
 * NsisUpdater and its own verifier, from node_modules. Only PowerShell is a
 * stand-in: it answers after the time the tester's PC took, and is cut off at
 * the caller's `timeout` the way Node cuts off a real child process.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const cp = req('child_process');
const osMod = req('os');
const UPD = path.dirname(req.resolve('electron-updater', { paths: [D] }));   // node_modules/electron-updater/out
const { NsisUpdater } = req(path.join(UPD, 'NsisUpdater.js'));

const FILE = '/tmp/qm-update/MODHS AI Agent Setup 1.0.14.exe';
const OURS = 'CN=Sami Eskirjeh, O=Sami Eskirjeh, L=Orlando, S=Florida, C=US';

/** PowerShell's Get-AuthenticodeSignature, answering after `takesMs`. */
function powerShell({ takesMs, status = 0, subject = OURS }) {
  const calls = [];
  vi.spyOn(cp, 'execFile').mockImplementation((cmd, args, options, cb) => {
    const command = String(args[args.length - 1] || '');
    const literal = command.match(/-LiteralPath '((?:[^']|'')*)'/);
    const file = literal ? literal[1].replace(/''/g, "'") : null;
    calls.push({ cmd, args, options, file });
    setImmediate(() => {
      if (options && options.timeout && takesMs > options.timeout) {
        // What Node hands back when it kills a child at its timeout.
        cb(Object.assign(new Error(`Command failed: ${cmd} ${args.join(' ')}`), { killed: true, signal: 'SIGTERM', code: null }), '', '');
        return;
      }
      cb(null, JSON.stringify({
        SignerCertificate: { Subject: subject, Thumbprint: 'AB12', RawData: [1, 2, 3] },
        Status: status,
        StatusMessage: status === 0 ? 'Signature verified.' : 'The file is not signed.',
        Path: file,
      }), '');
    });
    return { on() {}, kill() {} };
  });
  // The library's "is PowerShell usable at all" probe after a failure: it is.
  vi.spyOn(cp, 'execFileSync').mockImplementation(() => Buffer.from('"test"'));
  // Windows 11, as on the tester's PC. The library skips the check on any
  // release that starts "6." (Windows 7), which a Linux 6.x kernel also does.
  vi.spyOn(osMod, 'release').mockReturnValue('10.0.26100');
  return calls;
}

function nsisUpdater() {
  const u = new NsisUpdater(null, { version: '1.0.13' });
  // app-update.yml's publisherName: package.json build.win.publisherName.
  u.configOnDisk = { value: Promise.resolve({ publisherName: ['Sami Eskirjeh'] }) };
  return u;
}

/** The real ipc/updater.js, registered on a real NsisUpdater; electron faked. */
function registerOn(autoUpdater) {
  const userData = mkdtempSync(path.join(os.tmpdir(), 'qm-sig-'));
  autoUpdater.checkForUpdates = vi.fn(async () => null);   // no network
  const fakes = {
    electron: {
      app: { isPackaged: true, on: vi.fn(), getPath: () => userData, getVersion: () => '1.0.13' },
      ipcMain: { handle: () => {} },
      powerMonitor: { getSystemIdleTime: () => 0, getSystemIdleState: () => 'active' },
    },
    'electron-updater': { autoUpdater },
  };
  const set = (id, exports) => { const f = req.resolve(id, { paths: [D] }); req.cache[f] = { id: f, filename: f, loaded: true, exports }; return f; };
  const keys = [set('electron', fakes.electron), set('electron-updater', fakes['electron-updater']),
    set(path.join(D, 'lib/appState.js'), { mainWindow: null }),
    set(path.join(D, 'ipc/meeting.js'), { meetingBusy: () => false })];
  const file = path.join(D, 'ipc/updater.js');
  delete req.cache[file];
  req(file).register();
  return () => { for (const k of [...keys, file]) delete req.cache[k]; try { rmSync(userData, { recursive: true, force: true }); } catch {} };
}

let cleanup = null;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });   // register()'s checks never fire
  for (const m of ['log', 'info', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { if (cleanup) cleanup(); cleanup = null; vi.useRealTimers(); vi.restoreAllMocks(); });

describe("electron-updater's own check gives Windows 20 seconds (node_modules)", () => {
  it('throws away a validly signed 1.0.14 that took 22.2 s to check: the tester\'s log', async () => {
    const calls = powerShell({ takesMs: 22200 });
    await expect(nsisUpdater().verifySignature(FILE)).rejects.toThrow(/Command failed/);
    expect(calls[0].options.timeout).toBe(20 * 1000);
  });

  it('passed the same installer at 13.1 s (1.0.13, the day before)', async () => {
    powerShell({ takesMs: 13100 });
    await expect(nsisUpdater().verifySignature(FILE)).resolves.toBeNull();
  });
});

describe("QuickMind's updater gives the check time to finish", () => {
  it('a 22.2 s check passes, so the download is kept and installs', async () => {
    const updater = nsisUpdater();
    cleanup = registerOn(updater);
    const calls = powerShell({ takesMs: 22200 });
    await expect(updater.verifySignature(FILE)).resolves.toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe(FILE);
    expect(calls[0].options.timeout).toBe(3 * 60 * 1000);
    expect(calls[0].options.windowsHide).toBe(true);   // no console window over the user's work
  });

  it('so does the 38 s the check took by hand', async () => {
    const updater = nsisUpdater();
    cleanup = registerOn(updater);
    powerShell({ takesMs: 38000 });
    await expect(updater.verifySignature(FILE)).resolves.toBeNull();
  });

  it('a check that never answers still ends, at 3 minutes, and the download is not installed', async () => {
    const updater = nsisUpdater();
    cleanup = registerOn(updater);
    powerShell({ takesMs: 3 * 60 * 1000 + 1 });
    await expect(updater.verifySignature(FILE)).rejects.toThrow(/Command failed/);
  });

  it('the verdicts are the library\'s: another publisher, or no valid signature, is refused', async () => {
    const updater = nsisUpdater();
    cleanup = registerOn(updater);
    powerShell({ takesMs: 22200, subject: 'CN=Someone Else, O=Someone Else, C=US' });
    expect(await updater.verifySignature(FILE)).toMatch(/^publisherNames: Sami Eskirjeh, raw info: /);
    vi.restoreAllMocks();
    for (const m of ['log', 'info', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
    powerShell({ takesMs: 22200, status: 2 });
    expect(await updater.verifySignature(FILE)).toMatch(/"Status": 2/);
  });

  it('…and they are the very answers the library gives the same installers when it has the time', async () => {
    const lib = req(path.join(UPD, 'windowsExecutableCodeSignatureVerifier.js'));
    const updater = nsisUpdater();
    cleanup = registerOn(updater);
    for (const opts of [{}, { subject: 'CN=Someone Else, O=Someone Else, C=US' }, { status: 2 }, { subject: 'CN=Sami Eskirjeh' }]) {
      vi.restoreAllMocks();
      for (const m of ['log', 'info', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
      powerShell({ takesMs: 1000, ...opts });
      const theirs = await lib.verifySignature(['Sami Eskirjeh'], FILE, console);
      const ours = await updater.verifySignature(FILE);
      expect(ours).toEqual(theirs);
    }
  });
});

describe('lib/updateSignature.js', () => {
  it('only the Windows updater has a signature check to lengthen; a Mac updater is left as it is', () => {
    const { lengthen } = req(path.join(D, 'lib/updateSignature.js'));
    const mac = { quitAndInstall() {} };
    expect(lengthen(mac)).toBe(false);
    expect('verifyUpdateCodeSignature' in mac).toBe(false);
    expect(lengthen(nsisUpdater())).toBe(true);
  });

  it('the library calls through the lengthening wrapper, and execFile is itself again before the check answers', async () => {
    const { check } = req(path.join(D, 'lib/updateSignature.js'));
    powerShell({ takesMs: 1000 });
    const faked = cp.execFile;
    const impl = faked.getMockImplementation();
    let during = null;
    faked.mockImplementation((...a) => { during = cp.execFile; return impl(...a); });
    const pending = check()(['Sami Eskirjeh'], FILE);
    expect(during && during.name).toBe('lengthenSignatureCheck');   // swapped while the library called it
    expect(cp.execFile).toBe(faked);                                  // and put back as soon as that call returned
    await expect(pending).resolves.toBeNull();
    expect(cp.execFile).toBe(faked);
  });

  it('another execFile call is passed through untouched', async () => {
    const { check } = req(path.join(D, 'lib/updateSignature.js'));
    powerShell({ takesMs: 1000 });
    const faked = cp.execFile;
    const impl = faked.getMockImplementation();
    const seen = [];
    // The library's call, then (inside it) one of another kind: only the first is lengthened.
    faked.mockImplementation((cmd, args, options, cb) => {
      seen.push(options);
      const first = seen.length === 1;
      if (first) cp.execFile('git', ['--version'], { timeout: 5000 }, () => {});
      return first ? impl(cmd, args, options, cb) : { on() {} };
    });
    await check()(['Sami Eskirjeh'], FILE);
    expect(seen[0].timeout).toBe(3 * 60 * 1000);
    expect(seen[1]).toEqual({ timeout: 5000 });
  });

  it('says how long the check took, in the log', async () => {
    const { lengthen } = req(path.join(D, 'lib/updateSignature.js'));
    const updater = nsisUpdater();
    lengthen(updater);
    powerShell({ takesMs: 1000 });
    await updater.verifySignature(FILE);
    const lines = console.info.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => /^\[updater\] signature check took \d+\.\d s \(limit 180 s\): signed by the publisher$/.test(l))).toBe(true);
  });
});
