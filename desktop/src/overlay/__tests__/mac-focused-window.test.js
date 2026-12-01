import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(desktopRoot, rel), 'utf8');

const macCapture = read('lib/macCapture.js');
const focusTracker = read('lib/focusTracker.js');

// While you share your screen, Chrome owns a floating "you are sharing your
// screen" bar that outranks every real window in the process z-order. Ask
// System Events for the process's FRONT window and you get the bar — so the
// chip title, the focused-window screenshot, and the browser text read all
// stayed pinned to the meeting no matter which tab or app the user moved to.

describe('the focused-window handler', () => {
  it('exists and is exported for the tracker to prepend', () => {
    expect(macCapture).toMatch(/const _AS_FOCUSED_WINDOW = `on qmFW\(fp\)/);
    expect(macCapture).toMatch(/AS_FOCUSED_WINDOW: _AS_FOCUSED_WINDOW,/);
  });

  it('asks for the focused window first', () => {
    expect(macCapture).toMatch(/attribute "AXFocusedWindow" of fp/);
  });

  it('falls back to the main window before the front one', () => {
    // A floating utility panel is never AXMain either, so this still skips the
    // sharing bar when AXFocusedWindow isn't exposed.
    const h = macCapture.slice(macCapture.indexOf('on qmFW(fp)'), macCapture.indexOf('end qmFW'));
    const axFocused = h.indexOf('AXFocusedWindow');
    const axMain = h.indexOf('AXMain');
    const front = h.indexOf('front window of fp');
    expect(axFocused).toBeGreaterThanOrEqual(0);
    expect(axMain).toBeGreaterThan(axFocused);
    expect(front).toBeGreaterThan(axMain);
  });

  it('still answers something when no AX attribute is available', () => {
    // Unchanged behaviour wherever the attributes aren't exposed — the fix must
    // not cost us the title on apps that were working fine.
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
    // This is the one the user watches: the Screen Context chip.
    expect(focusTracker).toMatch(/set w to name of \(my qmFW\(fp\)\)/);
    expect(focusTracker).toMatch(/AS_FOCUSED_WINDOW \+ `try/);
    expect(focusTracker).not.toMatch(/name of front window of fp/);
  });

  it('the focused-window screenshot frames the focused window', () => {
    expect(macCapture).toMatch(/set fw to my qmFW\(fp\)/);
  });

  it('the browser text/URL read keys off the focused window', () => {
    // The earlier "Meet always wins" fix swapped the browser's own z-order for
    // System Events' z-order — two z-orders, and the sharing bar tops both, so
    // the read it was written to protect stayed hijacked.
    expect(macCapture).toMatch(/set out to name of \(my qmFW\(fp\)\)/);
    expect(macCapture).not.toMatch(/set out to name of first window of fp/);
  });

  it('the picker names the tab, not the bar floating over it', () => {
    expect(macCapture).toMatch(/set winTitle to name of \(my qmFW\(p\)\)/);
    expect(macCapture).not.toMatch(/set winTitle to name of front window of p/);
  });

  it('leaves the browsers own scripting model alone', () => {
    // `current tab of front window` is Chrome/Safari's OWN window class, which
    // means a browser window — not the AX z-order, and not something qmFW can
    // or should be pointed at.
    expect(macCapture).toMatch(/current tab of front window/);
  });
});

describe('the frontmost read cannot pile up on itself', () => {
  // The other half of "it refuses to look at anything else": the poll fires
  // every 1100ms, so a slow read overlaps the next. Under load the overlapping
  // spawns starve each other, every one blows its timeout, and the early return
  // on `err` means the chip stops updating at all — frozen on whatever it last
  // resolved, which is the meeting.
  it('skips a poll while a read is still running', () => {
    expect(focusTracker).toMatch(/let _trackerInFlight = false;/);
    expect(focusTracker).toMatch(/if \(_trackerInFlight\) \{/);
    expect(focusTracker).toMatch(/_trackerInFlight = true;/);
  });

  it('always clears the flag, including on failure', () => {
    // A flag that sticks would freeze tracking permanently — worse than the bug.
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
    // Silent early returns are how this stayed invisible for so long.
    expect(focusTracker).toMatch(/_trackerSkips === 5/);
    expect(focusTracker).toMatch(/app tracking is stalled/);
  });

  it('forgets the stall once a read succeeds', () => {
    expect(focusTracker).toMatch(/_trackerSkips = 0;/);
  });
});
