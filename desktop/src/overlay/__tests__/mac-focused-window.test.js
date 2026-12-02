import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(desktopRoot, rel), 'utf8');

const macCapture = read('lib/macCapture.js');
const focusTracker = read('lib/focusTracker.js');


describe('the focused-window handler', () => {
  it('exists and is exported for the tracker to prepend', () => {
    expect(macCapture).toMatch(/const _AS_FOCUSED_WINDOW = `on qmFW\(fp\)/);
    expect(macCapture).toMatch(/AS_FOCUSED_WINDOW: _AS_FOCUSED_WINDOW,/);
  });

  it('asks for the focused window first', () => {
    expect(macCapture).toMatch(/attribute "AXFocusedWindow" of fp/);
  });

  it('falls back to the main window before the front one', () => {
    const h = macCapture.slice(macCapture.indexOf('on qmFW(fp)'), macCapture.indexOf('end qmFW'));
    const axFocused = h.indexOf('AXFocusedWindow');
    const axMain = h.indexOf('AXMain');
    const front = h.indexOf('front window of fp');
    expect(axFocused).toBeGreaterThanOrEqual(0);
    expect(axMain).toBeGreaterThan(axFocused);
    expect(front).toBeGreaterThan(axMain);
  });

  it('still answers something when no AX attribute is available', () => {
    const h = macCapture.slice(macCapture.indexOf('on qmFW(fp)'), macCapture.indexOf('end qmFW'));
    expect(h).toMatch(/return front window of fp/);
  });

  it('survives a process with no windows at all', () => {
    const h = macCapture.slice(macCapture.indexOf('on qmFW(fp)'), macCapture.indexOf('end qmFW'));
    expect(h).toMatch(/return missing value/);
  });
});

describe('every window read goes through it', () => {
  it('the chip tracker reads the focused window', () => {
    expect(focusTracker).toMatch(/set w to name of \(my qmFW\(fp\)\)/);
    expect(focusTracker).toMatch(/AS_FOCUSED_WINDOW \+ `try/);
    expect(focusTracker).not.toMatch(/name of front window of fp/);
  });

  it('the focused-window screenshot frames the focused window', () => {
    expect(macCapture).toMatch(/set fw to my qmFW\(fp\)/);
  });

  it('the browser text/URL read keys off the focused window', () => {
    expect(macCapture).toMatch(/set out to name of \(my qmFW\(fp\)\)/);
    expect(macCapture).not.toMatch(/set out to name of first window of fp/);
  });

  it('the picker names the tab, not the bar floating over it', () => {
    expect(macCapture).toMatch(/set winTitle to name of \(my qmFW\(p\)\)/);
    expect(macCapture).not.toMatch(/set winTitle to name of front window of p/);
  });

  it('leaves the browsers own scripting model alone', () => {
    expect(macCapture).toMatch(/current tab of front window/);
  });
});

describe('the frontmost read cannot pile up on itself', () => {
  it('skips a poll while a read is still running', () => {
    expect(focusTracker).toMatch(/let _trackerInFlight = false;/);
    expect(focusTracker).toMatch(/if \(_trackerInFlight\) \{/);
    expect(focusTracker).toMatch(/_trackerInFlight = true;/);
  });

  it('always clears the flag, including on failure', () => {
    const cb = focusTracker.slice(focusTracker.indexOf('`osascript "${state._macTrackerScriptPath}"`'));
    const body = cb.slice(0, cb.indexOf('}, TICK_MS);'));
    expect(body).toMatch(/\(err, out\) => \{\s*\n\s*_trackerInFlight = false;/);
  });

  it('gives the read longer than the poll interval', () => {
    const m = focusTracker.match(/`osascript "\$\{state\._macTrackerScriptPath\}"`,\s*\n\s*\{ timeout: (\d+) \}/);
    expect(m).toBeTruthy();
    expect(Number(m[1])).toBeGreaterThan(1100);
  });

  it('says so in the log when it stalls, once', () => {
    expect(focusTracker).toMatch(/_trackerSkips === 5/);
    expect(focusTracker).toMatch(/app tracking is stalled/);
  });

  it('forgets the stall once a read succeeds', () => {
    expect(focusTracker).toMatch(/_trackerSkips = 0;/);
  });
});
