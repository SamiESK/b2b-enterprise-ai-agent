import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const WM = read('lib/windowManager.js');
const STATE = read('lib/appState.js');


describe('hover has its own clock', () => {
  it('polls fast enough to feel immediate', () => {
    const m = WM.match(/const PILL_HOVER_POLL_MS = (\d+);/);
    expect(m, 'the fast clock is named, not a magic number').toBeTruthy();
    expect(Number(m[1])).toBeLessThanOrEqual(25);
    expect(WM).toMatch(/setInterval\(_pillHoverTick, PILL_HOVER_POLL_MS\)/);
  });

  it('leaves the housekeeping tick at its own, slower cadence', () => {
    expect(WM).toMatch(/\}, 150\);/);
  });

  it('no longer runs the hover state machine inside the slow tick', () => {
    const slow = WM.slice(WM.indexOf('state.floatingPillTrackInterval = setInterval'), WM.indexOf('}, 150);'));
    expect(slow).not.toMatch(/state\.pillHoverOpen = true/);
    expect(slow).not.toMatch(/send\('pill-hover'/);
  });

  it('makes the intent delay an actual delay, not a poll artefact', () => {
    const m = WM.match(/const PILL_HOVER_INTENT_MS = (\d+);/);
    expect(m).toBeTruthy();
    expect(WM).toMatch(/nowTs - state\.pillHoverSince >= PILL_HOVER_INTENT_MS/);
    expect(Number(m[1])).toBe(100);
  });
});

describe('the fast tick stays cheap', () => {
  const fn = WM.slice(WM.indexOf('function _pillHoverTick()'), WM.indexOf('function startFloatingPillDisplayTracking'));

  it('makes one native call per tick', () => {
    expect(fn).toMatch(/screen\.getCursorScreenPoint\(\)/);
    for (const costly of ['getAllDisplays', 'pillPositionFor', '_forceMacOverlayVisible', '_forceWinOverlayVisible', 'getDisplayNearestPoint']) {
      expect(fn, `${costly} must not run at hover cadence`).not.toContain(costly);
    }
  });

  it('reuses a rect instead of reading bounds every tick', () => {
    expect(fn).toMatch(/state\._pillHoverRect/);
    expect(fn).toMatch(/nowRect - \(state\._pillHoverRectAt \|\| 0\) > 250/);
    expect((fn.match(/getBounds\(\)/g) || []).length).toBe(1);
  });

  it('re-reads the rect when something moves the window', () => {
    const slow = WM.slice(WM.indexOf('state.floatingPillTrackInterval = setInterval'), WM.indexOf('}, 150);'));
    expect(slow).toMatch(/state\._pillHoverRectAt = 0;/);
  });
});

describe('the guards the old placement gave it for free', () => {
  const fn = WM.slice(WM.indexOf('function _pillHoverTick()'), WM.indexOf('function startFloatingPillDisplayTracking'));

  it('never runs during a morph', () => {
    expect(fn).toMatch(/state\.stripMorphing/);
  });

  it('never runs during a drag', () => {
    expect(fn).toMatch(/state\.pillDragging/);
  });

  it('only runs while collapsed', () => {
    expect(fn).toMatch(/state\.pillViewMode !== 'collapsed'/);
  });

  it('keeps the post-collapse block', () => {
    expect(fn).toMatch(/state\.pillHoverBlockedUntilLeave/);
  });

  it('keeps the hysteresis — snug closed, generous open', () => {
    expect(fn).toMatch(/_anchorZone\(b, 180, 100, false\)/);
    expect(fn).toMatch(/_cursorOverCollapsedPill\(b\)/);
  });

  it('survives a window that dies between ticks', () => {
    expect(fn).toMatch(/if \(!win \|\| win\.isDestroyed\(\)\) return;/);
  });
});

describe('the clock is started and stopped with the window', () => {
  it('is declared in state', () => {
    expect(STATE).toMatch(/pillHoverPollInterval: null,/);
    expect(STATE).toMatch(/_pillHoverRect: null,/);
  });

  it('stops when the window goes away mid-run', () => {
    const slow = WM.slice(WM.indexOf('state.floatingPillTrackInterval = setInterval'));
    expect(slow.slice(0, 700)).toMatch(/clearInterval\(state\.pillHoverPollInterval\)/);
  });

  it('stops on the explicit teardown too', () => {
    expect((WM.match(/clearInterval\(state\.pillHoverPollInterval\)/g) || []).length).toBe(2);
  });

  it('does not start a second one', () => {
    expect(WM).toMatch(/if \(!state\.pillHoverPollInterval\) \{/);
  });
});

describe('main and the renderer hold one hover state, not two', () => {
  const fn = WM.slice(WM.indexOf('function _pillHoverTick()'), WM.indexOf('function startFloatingPillDisplayTracking'));
  const push = WM.slice(WM.indexOf('function _pushPillHover'), WM.indexOf('function _pillHoverTick()'));

  it('closes the renderer without first asking main whether it is open', () => {
    const leave = fn.slice(fn.indexOf('state.pillHoverBlockedUntilLeave = false'));
    expect(leave).not.toMatch(/if \(state\.pillHoverOpen\)\s*\{/);
    expect(leave).toMatch(/_pushPillHover\(win, false\)/);
  });

  it('routes both directions through the one push', () => {
    expect(fn).toMatch(/_pushPillHover\(win, true\)/);
    expect(fn).not.toMatch(/send\('pill-hover'/);
  });

  it('dedupes against the renderer\'s copy, not main\'s model', () => {
    expect(push).toMatch(/state\.pillHoverSent === next/);
    expect(push).not.toMatch(/state\.pillHoverOpen/);
    expect(push).toMatch(/state\.pillHoverSent = next;/);
  });

  it('keeps the leave-branch push cheap enough to run every tick', () => {
    const guard = push.indexOf('state.pillHoverSent === next');
    const send  = push.indexOf("send('pill-hover'");
    expect(guard).toBeGreaterThan(-1);
    expect(send).toBeGreaterThan(guard);
    expect(push).toMatch(/try \{[\s\S]*send\('pill-hover', next\);[\s\S]*state\.pillHoverSent = next;[\s\S]*\} catch/);
  });

  it('is declared in state and reset with the window', () => {
    expect(STATE).toMatch(/pillHoverSent: false,/);
    const closed = WM.slice(WM.indexOf("win.on('closed'"), WM.indexOf("startFloatingPillDisplayTracking();"));
    expect(closed).toMatch(/state\.pillHoverSent = false;/);
  });

  it('leaves the two silent resets silent, on purpose', () => {
    for (const marker of ['state.pillRung = _dictating', 'state.pillDragging = false;\n      state.pillHoverOpen = false;']) {
      const at = WM.indexOf(marker);
      expect(at, `expected to find ${marker}`).toBeGreaterThan(-1);
      expect(WM.slice(at, at + 900)).not.toMatch(/_pushPillHover|send\('pill-hover'/);
    }
  });
});
