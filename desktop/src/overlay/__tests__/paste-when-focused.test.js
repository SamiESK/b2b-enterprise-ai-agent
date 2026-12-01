import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * QuickDot pastes once the app has the keyboard back, not after a flat 400 ms
 * (lib/pasteWhenFocused.js). 2026-11-05: "it is slow. the processing time of a
 * quickdot actions". On Windows the dot never takes the focus; on a Mac it
 * hands it back as it closes. Either way the app is usually back well before
 * 400 ms, which stays the most it ever waits.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const W = require_(path.join(D, 'lib/pasteWhenFocused.js'));

// A clock and timers that only move when told to.
function sim() {
  let t = 0;
  const timers = [];
  return {
    now: () => t,
    setTimer: (fn, ms) => { timers.push({ at: t + ms, fn }); },
    run(until = 2000) {
      while (timers.length) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers.shift();
        if (next.at > until) break;
        t = next.at;
        next.fn();
      }
    },
  };
}
function pasteAt(focusFrom) {
  const s = sim();
  let at = null;
  const lines = [];
  W.whenFocusIsBack({
    now: s.now, setTimer: s.setTimer,
    targetHasFocus: () => (typeof focusFrom === 'function' ? focusFrom(s.now()) : focusFrom),
    log: (l) => lines.push(l),
  }, () => { at = s.now(); });
  s.run();
  return { at, lines };
}

describe('when the paste goes', () => {
  it('the app already has the focus (Windows: the dot never takes it): after the settle only', () => {
    expect(pasteAt(true).at).toBe(W.SETTLE_MS);
  });

  it('the focus comes back after 60 ms (a Mac, the dot handing it back): about 60 ms + the settle', () => {
    const { at, lines } = pasteAt((t) => t >= 60);
    expect(at).toBeGreaterThanOrEqual(60 + W.SETTLE_MS);
    expect(at).toBeLessThan(60 + W.POLL_MS + W.SETTLE_MS + 1);
    expect(lines[0]).toMatch(/^focus is back after \d+ ms/);
  });

  it('the focus never comes back: at 400 ms, as it always did', () => {
    const { at, lines } = pasteAt(false);
    expect(at).toBeGreaterThanOrEqual(W.MAX_MS);
    expect(at).toBeLessThan(W.MAX_MS + W.POLL_MS);
    expect(lines[0]).toMatch(/not back after/);
  });

  it('the focus cannot be told (no Accessibility, no window): exactly the old 400 ms', () => {
    expect(pasteAt(null).at).toBe(W.MAX_MS);
  });

  it('a check that throws counts as "cannot tell"', () => {
    expect(pasteAt(() => { throw new Error('ax'); }).at).toBe(W.MAX_MS);
  });

  it('never later than 400 ms + one poll, never sooner than the settle', () => {
    expect(W.MAX_MS).toBe(400);
    for (const back of [0, 15, 100, 250, 399, 10000]) {
      const { at } = pasteAt((t) => t >= back);
      expect(at).toBeGreaterThanOrEqual(Math.min(back, W.MAX_MS));
      expect(at).toBeLessThanOrEqual(W.MAX_MS + W.POLL_MS + W.SETTLE_MS);
    }
  });
});

describe('QuickDot uses it', () => {
  const MD = readFileSync(path.join(D, 'ipc/magicDot.js'), 'utf8');
  const start = MD.indexOf("ipcMain.on('magic-dot:type'");
  const handler = MD.slice(start, MD.indexOf("ipcMain.on('magic-dot:copy'", start));

  it('the paste waits on the focus, not a flat 400 ms', () => {
    expect(handler).toMatch(/require\('\.\.\/lib\/pasteWhenFocused'\)\.whenFocusIsBack\(\{/);
    expect(handler).toMatch(/targetHasFocus: \(\) => _targetHasFocus\(hwnd\)/);
    expect(handler).not.toMatch(/\}, 400\);\s*\}\);\s*$/);
  });

  it('the focus is read without asking any app: AX on a Mac, the foreground window on Windows', () => {
    expect(MD).toMatch(/const pid = require\('\.\.\/lib\/macSelection'\)\.frontmostPid\(\);\s*return pid == null \? null : pid !== process\.pid;/);
    expect(MD).toMatch(/return Number\(require\('\.\.\/lib\/winFocus'\)\.getForegroundWindow\(\)\) === Number\(hwnd\);/);
  });

  it('a run logs how long it took, the selection read apart', () => {
    expect(MD).toMatch(/answered in \$\{Date\.now\(\) - _tRun\} ms \(selection read \$\{_tRead\} ms/);
  });
});
