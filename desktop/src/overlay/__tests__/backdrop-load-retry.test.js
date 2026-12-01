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

// ── Why this file exists ─────────────────────────────────────────────────────
//
// The .node used to be loaded exactly once, at module scope. One failed dlopen
// and the addon stayed null for the whole process: isSupported() false forever,
// no backdrop on any window, and the pill painting its opaque fallback chrome.
// The only cure was quitting and reopening — which is exactly how it presented
// in the field, as a solid black pill on the first launch of a freshly
// downloaded build and glass on the second.
//
// A first launch is the worst possible moment to be one-shot about this: macOS
// is assessing the bundle right then (quarantine, Gatekeeper, signature checks
// on every nested binary), and a dlopen that fails once there succeeds forever
// after.
//
// The facade is pure JS, so this runs the real thing rather than grepping it:
// point QM_BACKDROP_BINARY at a file that doesn't exist yet, then create it.

/** The exports the facade demands before it will accept a binary. */
const REQUIRED = ['capabilities', 'shapeApiVersion', 'attach', 'setMaterial', 'setShape',
                  'animateShape', 'reassert', 'metrics', 'detach', 'detachAll'];

const STUB = `
module.exports = {
${REQUIRED.map(fn => `  ${fn}: () => ({}),`).join('\n')}
};
module.exports.capabilities = () => ({ buildOk: true, logicalGeometry: true });
`;

/** A stub missing one required export — a rebuild someone forgot. */
const STALE = `
module.exports = {
${REQUIRED.filter(f => f !== 'shapeApiVersion').map(fn => `  ${fn}: () => ({}),`).join('\n')}
};
module.exports.capabilities = () => ({ buildOk: true });
`;

let tmp, binPath, origPlatform, warnSpy;

/** Load a FRESH copy of the facade, with process.platform faked to darwin. */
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
  // SUPPORTED_PLATFORM is read at module scope, so this must be set first.
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-08-25T12:00:00Z'));
  // The facade reports its own verdict now, and several of these cases
  // deliberately drive it to the give-up path. Capture rather than print.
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
    // This is the whole fix: the window heals itself on the next glass guard
    // tick instead of waiting for the user to restart the app.
    const bd = loadFacade();
    expect(bd.isSupported()).toBe(false);

    writeFileSync(binPath, STUB, 'utf8');
    vi.setSystemTime(new Date('2026-08-25T12:00:05Z'));   // past the retry floor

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
    // dlopen is not free, and isSupported() is consulted on every guard tick.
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
    // THE SECOND FIELD REPORT, and the reason the bound is a clock rather than
    // a count of four. Retries only happen when something asks, and the thing
    // that asks is the 3s glass guard tick — so four tries was roughly nine
    // seconds of patience. A first Gatekeeper pass over a freshly downloaded
    // bundle outlasts that easily, the window shut mid-assessment, and the pill
    // was black for the rest of the session.
    const bd = loadFacade();
    for (let i = 1; i <= 10; i++) {
      vi.setSystemTime(new Date(`2026-08-25T12:00:${String(i * 5).padStart(2, '0')}Z`));
      bd.isSupported();
    }
    // Fifty seconds in — well past the old ceiling — and still willing.
    expect(bd.diagnostics().loadAttempts).toBeGreaterThan(4);
    expect(bd.isSupported()).toBe(false);
  });

  it('gives up eventually rather than retrying forever', () => {
    const bd = loadFacade();
    for (let i = 1; i <= 10; i++) {
      vi.setSystemTime(new Date(`2026-08-25T12:0${i}:00Z`));
      bd.isSupported();
    }
    // Ten minutes in, the answer is final: whatever this is, it is not macOS
    // still thinking about the bundle.
    const settled = bd.diagnostics().loadAttempts;
    vi.setSystemTime(new Date('2026-08-25T12:20:00Z'));
    bd.isSupported();
    expect(bd.diagnostics().loadAttempts).toBe(settled);
    expect(bd.isSupported()).toBe(false);
  });

  it('stops immediately on a stale binary — that is a build mistake, not a race', () => {
    // Retrying a wrong-shaped .node four times only delays the honest answer.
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
    // It used to fail in total silence, and the only visible symptom was a pill
    // painting opaque chrome — which reads as a styling choice, not a missing
    // native module.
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
    // A backdrop that cannot be created must never take a window down.
    const bd = loadFacade();
    const r = bd.attach({ id: 1, isDestroyed: () => false });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('addon-not-loaded');
  });
});

describe('the JS side does not cache the failure', () => {
  it('capabilities() refuses to memoise an empty table', () => {
    // `{}` is truthy, so the old `if (_capsCache) return _capsCache` treated
    // "the addon was not loaded when someone first asked" as the final answer
    // and pinned every capability false for the process — which would have
    // thrown away the retry above.
    const src = readFileSync(path.join(DESKTOP, 'lib', 'backdrop.js'), 'utf8');
    const fn = src.slice(src.indexOf('function capabilities()'));
    expect(fn.slice(0, fn.indexOf('\n}'))).toMatch(/Object\.keys\(caps\)\.length === 0.*\n?.*return caps;/);
  });
});
