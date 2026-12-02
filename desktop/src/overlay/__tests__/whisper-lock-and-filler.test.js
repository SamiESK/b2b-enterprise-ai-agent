import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..', '..', '..');
const WT = path.join(DESKTOP, 'native', 'whisper-transcriber');
const require_ = createRequire(import.meta.url);
const { createTranscribeLock, STALE_MS } = require_(path.join(WT, 'transcribeLock.js'));
const { isRecurringFillerWord } = require_(path.join(WT, 'segment-filters.js'));

function fakeFs({ busyRemovals = 0 } = {}) {
  const dirs = new Map();
  let clock = 1_000_000;
  let busy = busyRemovals;
  const err = (code) => Object.assign(new Error(code), { code });
  return {
    now: () => clock,
    tick: (ms) => { clock += ms; },
    dirs,
    fs: {
      mkdirSync: (p) => { if (dirs.has(p)) throw err('EEXIST'); dirs.set(p, clock); },
      rmdirSync: (p) => { if (!dirs.has(p)) throw err('ENOENT'); if (busy > 0) { busy--; throw err('EBUSY'); } dirs.delete(p); },
      statSync: (p) => { if (!dirs.has(p)) throw err('ENOENT'); return { mtimeMs: dirs.get(p) }; },
    },
  };
}

describe('transcribeLock: an abandoned lock is broken, not waited out', () => {
  it('acquires, releases, acquires again', async () => {
    const f = fakeFs();
    const lock = createTranscribeLock('/tmp/l', { fs: f.fs, now: f.now, sleep: async (ms) => f.tick(ms) });
    const held = await lock.acquire();
    expect(held).toBe(true);
    lock.release(held);
    expect(f.dirs.size).toBe(0);
    expect(await lock.acquire()).toBe(true);
  });

  it('breaks a lock older than STALE_MS instead of waiting the full timeout', async () => {
    const f = fakeFs();
    f.fs.mkdirSync('/tmp/l');
    f.tick(STALE_MS + 1);
    const logs = [];
    const lock = createTranscribeLock('/tmp/l', { fs: f.fs, now: f.now, sleep: async (ms) => f.tick(ms), log: (m) => logs.push(m) });
    const t0 = f.now();
    expect(await lock.acquire()).toBe(true);
    expect(f.now() - t0).toBeLessThan(1000);
    expect(logs.join(' ')).toMatch(/broke a stale transcribe lock/);
  });

  it('waits its turn for a lock that is genuinely in use', async () => {
    const f = fakeFs();
    f.fs.mkdirSync('/tmp/l');
    const lock = createTranscribeLock('/tmp/l', {
      fs: f.fs, now: f.now,
      sleep: async (ms) => { f.tick(ms); if (f.now() > 1_000_000 + 2000) f.dirs.delete('/tmp/l'); },
    });
    expect(await lock.acquire()).toBe(true);
  });

  it('retries a release Windows refused, instead of leaving the lock forever', () => {
    const f = fakeFs({ busyRemovals: 2 });
    const timers = [];
    const lock = createTranscribeLock('/tmp/l', { fs: f.fs, now: f.now, later: (fn) => timers.push(fn) });
    f.fs.mkdirSync('/tmp/l');
    lock.release(true);
    expect(f.dirs.has('/tmp/l')).toBe(true);
    timers.shift()();
    timers.shift()();
    expect(f.dirs.has('/tmp/l')).toBe(false);
  });

  it('is what the helper uses, and ships in the packaged helper bundle', () => {
    expect(readFileSync(path.join(WT, 'transcribe.js'), 'utf8')).toMatch(/require\('\.\/transcribeLock'\)\.createTranscribeLock\(LOCK_DIR/);
    expect(readFileSync(path.join(DESKTOP, 'scripts', 'stage-whisper-helper.js'), 'utf8')).toMatch(/'transcribeLock\.js'/);
  });
});

describe('isRecurringFillerWord: "customary" once is kept, again is dropped', () => {
  it('drops a one-word line the second time on the channel', () => {
    const seen = new Map();
    expect(isRecurringFillerWord('customary', seen)).toBe(false);
    expect(isRecurringFillerWord('Customary.', seen)).toBe(true);
    expect(isRecurringFillerWord('customary', seen)).toBe(true);
  });

  it('never drops the replies people really repeat', () => {
    const seen = new Map();
    for (let i = 0; i < 5; i++) {
      for (const w of ['Okay.', 'Yeah.', 'Right.', 'Exactly.', 'Perfect.', 'Thanks.']) {
        expect(isRecurringFillerWord(w, seen), w).toBe(false);
      }
    }
  });

  it('leaves sentences alone, even repeated ones', () => {
    const seen = new Map();
    expect(isRecurringFillerWord('The customary thing to do', seen)).toBe(false);
    expect(isRecurringFillerWord('The customary thing to do', seen)).toBe(false);
  });

  it('is applied after the voice gate in the helper', () => {
    const src = readFileSync(path.join(WT, 'transcribe.js'), 'utf8');
    expect(src.indexOf('isRecurringFillerWord(text, _oneWordSeen)')).toBeGreaterThan(src.indexOf('hasVoice(voiced, spanMs, SILERO_MIN_SPEECH_MS)'));
  });
});
