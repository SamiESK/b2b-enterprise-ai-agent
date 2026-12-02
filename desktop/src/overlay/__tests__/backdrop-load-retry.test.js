import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const FACADE = path.join(DESKTOP, 'native', 'qm-backdrop', 'index.js');


const REQUIRED = ['capabilities', 'shapeApiVersion', 'attach', 'setMaterial', 'setShape',
                  'animateShape', 'reassert', 'metrics', 'detach', 'detachAll'];

const STUB = `
module.exports = {
${REQUIRED.map(fn => `  ${fn}: () => ({}),`).join('\n')}
};
module.exports.capabilities = () => ({ buildOk: true, logicalGeometry: true });
`;

const STALE = `
module.exports = {
${REQUIRED.filter(f => f !== 'shapeApiVersion').map(fn => `  ${fn}: () => ({}),`).join('\n')}
};
module.exports.capabilities = () => ({ buildOk: true });
`;

let tmp, binPath, origPlatform, warnSpy;

function loadFacade() {
  delete require_.cache[require_.resolve(FACADE)];
  delete require_.cache[binPath];
  return require_(FACADE);
}

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'qm-backdrop-'));
  binPath = path.join(tmp, 'stub-backdrop.js');
  process.env.QM_BACKDROP_BINARY = binPath;
  origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-08-25T12:00:00Z'));
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

const warnings = () => warnSpy.mock.calls.flat().join(' ');

afterEach(() => {
  warnSpy.mockRestore();
  vi.useRealTimers();
  Object.defineProperty(process, 'platform', origPlatform);
  delete process.env.QM_BACKDROP_BINARY;
  delete require_.cache[require_.resolve(FACADE)];
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

describe('a first-launch load failure is not the final answer', () => {
  it('reports unsupported when the binary is missing', () => {
    const bd = loadFacade();
    expect(bd.isSupported()).toBe(false);
    expect(bd.diagnostics().loadError).toBeTruthy();
  });

  it('picks the binary up once it becomes loadable', () => {
    const bd = loadFacade();
    expect(bd.isSupported()).toBe(false);

    writeFileSync(binPath, STUB, 'utf8');
    vi.setSystemTime(new Date('2026-08-25T12:00:05Z'));

    expect(bd.isSupported()).toBe(true);
    expect(bd.diagnostics().loadedFrom).toBe(binPath);
  });

  it('clears the recorded error when it recovers', () => {
    const bd = loadFacade();
    expect(bd.diagnostics().loadError).toBeTruthy();
    writeFileSync(binPath, STUB, 'utf8');
    vi.setSystemTime(new Date('2026-08-25T12:00:05Z'));
    bd.isSupported();
    expect(bd.diagnostics().loadError).toBeNull();
  });

  it('does not retry faster than the floor', () => {
    const bd = loadFacade();
    const first = bd.diagnostics().loadAttempts;
    bd.isSupported();
    bd.isSupported();
    bd.isSupported();
    expect(bd.diagnostics().loadAttempts).toBe(first);
  });

  it('does retry once the floor has passed', () => {
    const bd = loadFacade();
    const first = bd.diagnostics().loadAttempts;
    vi.setSystemTime(new Date('2026-08-25T12:00:05Z'));
    bd.isSupported();
    expect(bd.diagnostics().loadAttempts).toBe(first + 1);
  });

  it('keeps trying right through a slow first launch', () => {
    const bd = loadFacade();
    for (let i = 1; i <= 10; i++) {
      vi.setSystemTime(new Date(`2026-08-25T12:00:${String(i * 5).padStart(2, '0')}Z`));
      bd.isSupported();
    }
    expect(bd.diagnostics().loadAttempts).toBeGreaterThan(4);
    expect(bd.isSupported()).toBe(false);
  });

  it('gives up eventually rather than retrying forever', () => {
    const bd = loadFacade();
    for (let i = 1; i <= 10; i++) {
      vi.setSystemTime(new Date(`2026-08-25T12:0${i}:00Z`));
      bd.isSupported();
    }
    const settled = bd.diagnostics().loadAttempts;
    vi.setSystemTime(new Date('2026-08-25T12:20:00Z'));
    bd.isSupported();
    expect(bd.diagnostics().loadAttempts).toBe(settled);
    expect(bd.isSupported()).toBe(false);
  });

  it('stops immediately on a stale binary — that is a build mistake, not a race', () => {
    writeFileSync(binPath, STALE, 'utf8');
    const bd = loadFacade();
    expect(bd.isSupported()).toBe(false);
    expect(bd.diagnostics().loadError).toMatch(/STALE BINARY.*shapeApiVersion/);
    const attempts = bd.diagnostics().loadAttempts;
    vi.setSystemTime(new Date('2026-08-25T12:00:30Z'));
    bd.isSupported();
    expect(bd.diagnostics().loadAttempts).toBe(attempts);
  });

  it('a successful load latches — it cannot come undone', () => {
    writeFileSync(binPath, STUB, 'utf8');
    const bd = loadFacade();
    expect(bd.isSupported()).toBe(true);
    rmSync(binPath);
    vi.setSystemTime(new Date('2026-08-25T12:00:30Z'));
    expect(bd.isSupported()).toBe(true);
  });

  it('says so in the log when it gives up', () => {
    const bd = loadFacade();
    for (let i = 1; i <= 10; i++) {
      vi.setSystemTime(new Date(`2026-08-25T12:0${i}:00Z`));
      bd.isSupported();
    }
    expect(warnings()).toMatch(/native glass unavailable/);
  });

  it('says so when it recovers, naming the attempt', () => {
    const bd = loadFacade();
    writeFileSync(binPath, STUB, 'utf8');
    vi.setSystemTime(new Date('2026-08-25T12:00:05Z'));
    bd.isSupported();
    expect(warnings()).toMatch(/native glass recovered on attempt 2/);
  });

  it('attach still fails safely while the addon is missing', () => {
    const bd = loadFacade();
    const r = bd.attach({ id: 1, isDestroyed: () => false });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('addon-not-loaded');
  });
});

describe('the JS side does not cache the failure', () => {
  it('capabilities() refuses to memoise an empty table', () => {
    const src = readFileSync(path.join(DESKTOP, 'lib', 'backdrop.js'), 'utf8');
    const fn = src.slice(src.indexOf('function capabilities()'));
    expect(fn.slice(0, fn.indexOf('\n}'))).toMatch(/Object\.keys\(caps\)\.length === 0.*\n?.*return caps;/);
  });
});
