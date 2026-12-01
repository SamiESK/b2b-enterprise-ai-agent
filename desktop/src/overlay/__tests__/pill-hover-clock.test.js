import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const WM = read('lib/windowManager.js');
const STATE = read('lib/appState.js');

/**
 * THE SILENT PILL FELT LIKE 10FPS BECAUSE IT WAS ANSWERED AT 6.7.
 *
 * Hover open/close lived inside the pill's housekeeping tick, which runs every
 * 150ms — the right cadence for re-homing a displaced window and re-asserting
 * topmost, and completely the wrong one for answering a cursor. The pill
 * noticed you had arrived up to 150ms late, and the 140ms intent delay then
 * resolved somewhere between 140ms and 290ms, differently every time.
 *
 * The expand itself was never the slow part: a rung change is CSS plus a
 * compositor clip, never a window resize (ipc/pill.js `pill-rung` reports; the
 * ladder in surface-morph.css does the rest). Only the answer was late.
 *
 * Source assertions: this needs a live Electron main process, a real cursor and
 * a real window.
 */

describe('hover has its own clock', () => {
  it('polls fast enough to feel immediate', () => {
    const m = WM.match(/const PILL_HOVER_POLL_MS = (\d+);/);
    expect(m, 'the fast clock is named, not a magic number').toBeTruthy();
    expect(Number(m[1])).toBeLessThanOrEqual(25);
    expect(WM).toMatch(/setInterval\(_pillHoverTick, PILL_HOVER_POLL_MS\)/);
  });

  it('leaves the housekeeping tick at its own, slower cadence', () => {
    // Re-homing, display hops and the topmost re-assert do NOT want 50Hz —
    // that is the whole reason for the split.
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
    // 100ms (2026-10-25: "from silent to semi-expanded… it's laggy" — nothing
    // at all moved for 140ms after the cursor arrived). Still a dwell: the
    // snug 80x34 zone is crossed in well under 100ms by a cursor on its way
    // past, so a pass-through does not open the pill.
    expect(Number(m[1])).toBe(100);
  });
});

describe('the fast tick stays cheap', () => {
  const fn = WM.slice(WM.indexOf('function _pillHoverTick()'), WM.indexOf('function startFloatingPillDisplayTracking'));

  it('makes one native call per tick', () => {
    // Everything expensive stays on the slow clock. At 50Hz an extra
    // getAllDisplays or pillPositionFor per tick would cost more than the
    // problem being solved.
    expect(fn).toMatch(/screen\.getCursorScreenPoint\(\)/);
    for (const costly of ['getAllDisplays', 'pillPositionFor', '_forceMacOverlayVisible', '_forceWinOverlayVisible', 'getDisplayNearestPoint']) {
      expect(fn, `${costly} must not run at hover cadence`).not.toContain(costly);
    }
  });

  it('reuses a rect instead of reading bounds every tick', () => {
    // The window does not resize on hover, so a slightly-aged rect is exact.
    expect(fn).toMatch(/state\._pillHoverRect/);
    expect(fn).toMatch(/nowRect - \(state\._pillHoverRectAt \|\| 0\) > 250/);
    // …and exactly one getBounds, on the refresh path only.
    expect((fn.match(/getBounds\(\)/g) || []).length).toBe(1);
  });

  it('re-reads the rect when something moves the window', () => {
    // The slow tick owns every legitimate move (cursor-hop, re-home, resnap),
    // so it is the one that can tell the hover test its rect went stale.
    const slow = WM.slice(WM.indexOf('state.floatingPillTrackInterval = setInterval'), WM.indexOf('}, 150);'));
    expect(slow).toMatch(/state\._pillHoverRectAt = 0;/);
  });
});

describe('the guards the old placement gave it for free', () => {
  const fn = WM.slice(WM.indexOf('function _pillHoverTick()'), WM.indexOf('function startFloatingPillDisplayTracking'));

  it('never runs during a morph', () => {
    // A morph owns the window's box; hit-testing a panel-sized window as a pill
    // is what flashed pill chrome across the shrinking panel.
    expect(fn).toMatch(/state\.stripMorphing/);
  });

  it('never runs during a drag', () => {
    expect(fn).toMatch(/state\.pillDragging/);
  });

  it('only runs while collapsed', () => {
    expect(fn).toMatch(/state\.pillViewMode !== 'collapsed'/);
  });

  it('keeps the post-collapse block', () => {
    // Right after a collapse the cursor is parked where the pill lands; opening
    // on that is the "collapse, then a pill pops back" second motion.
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
    // Two exits, two clears — a live interval on a destroyed window is a leak
    // that fires forever.
    expect((WM.match(/clearInterval\(state\.pillHoverPollInterval\)/g) || []).length).toBe(2);
  });

  it('does not start a second one', () => {
    expect(WM).toMatch(/if \(!state\.pillHoverPollInterval\) \{/);
  });
});

/**
 * …AND THEN IT SWALLOWED THE FIRST HOVER AFTER A COLLAPSE.
 *
 * The clock above was fast and correct, and the pill still would not open: you
 * had to move the cursor off and back "once or twice" before it popped up.
 *
 * The hover boolean lives in two processes. Main owns `state.pillHoverOpen`;
 * the renderer owns `pillHovered` (floating-btn.js), whose `expandPill()` opens
 * with `if (pillHovered) return`. collapseStrip resets MAIN'S copy on its own —
 * it has to, the window is mid-morph and cannot take a rung change — so main
 * reads "closed" while the renderer still holds `true` from before the strip
 * opened.
 *
 * The tick then asked the WRONG FLAG what to send: `if (state.pillHoverOpen)`
 * is main's own model, so it concluded there was nothing to close and never
 * sent the `false` that clears the renderer's. One round trip re-opened main
 * (swallowed by the stale flag), and only the second sent the close.
 *
 * The fix is to compare against what the renderer was LAST TOLD, which is its
 * own field. Source assertions: this needs a live main process, a real cursor
 * and two real processes to desynchronise.
 */
describe('main and the renderer hold one hover state, not two', () => {
  const fn = WM.slice(WM.indexOf('function _pillHoverTick()'), WM.indexOf('function startFloatingPillDisplayTracking'));
  const push = WM.slice(WM.indexOf('function _pushPillHover'), WM.indexOf('function _pillHoverTick()'));

  it('closes the renderer without first asking main whether it is open', () => {
    // THE REGRESSION, and only in the leave branch: `state.pillHoverOpen` is
    // still the right question a few lines up, where it picks the snug or the
    // generous zone. It is the wrong one for deciding what to TELL the
    // renderer — `if (state.pillHoverOpen) { … send('pill-hover', false) }` is
    // the exact shape that swallowed the hover.
    const leave = fn.slice(fn.indexOf('state.pillHoverBlockedUntilLeave = false'));
    expect(leave).not.toMatch(/if \(state\.pillHoverOpen\)\s*\{/);
    expect(leave).toMatch(/_pushPillHover\(win, false\)/);
  });

  it('routes both directions through the one push', () => {
    expect(fn).toMatch(/_pushPillHover\(win, true\)/);
    // …and nothing sends the channel behind its back.
    expect(fn).not.toMatch(/send\('pill-hover'/);
  });

  it('dedupes against the renderer\'s copy, not main\'s model', () => {
    // The whole point: `pillHoverSent` is what the renderer was told,
    // `pillHoverOpen` is what main believes. Comparing the send against the
    // model is the bug, so the guard must name the mirror.
    expect(push).toMatch(/state\.pillHoverSent === next/);
    expect(push).not.toMatch(/state\.pillHoverOpen/);
    expect(push).toMatch(/state\.pillHoverSent = next;/);
  });

  it('keeps the leave-branch push cheap enough to run every tick', () => {
    // It now fires unconditionally at 50Hz, so the dedupe is what stops it
    // being 50 IPC messages a second — it must come before the send, and the
    // mirror must only advance when the send actually happened.
    const guard = push.indexOf('state.pillHoverSent === next');
    const send  = push.indexOf("send('pill-hover'");
    expect(guard).toBeGreaterThan(-1);
    expect(send).toBeGreaterThan(guard);
    expect(push).toMatch(/try \{[\s\S]*send\('pill-hover', next\);[\s\S]*state\.pillHoverSent = next;[\s\S]*\} catch/);
  });

  it('is declared in state and reset with the window', () => {
    expect(STATE).toMatch(/pillHoverSent: false,/);
    // A recreated window boots a renderer at false; a mirror still reading true
    // would dedupe the first real close away.
    const closed = WM.slice(WM.indexOf("win.on('closed'"), WM.indexOf("startFloatingPillDisplayTracking();"));
    expect(closed).toMatch(/state\.pillHoverSent = false;/);
  });

  it('leaves the two silent resets silent, on purpose', () => {
    // collapseStrip and the drag drop settle must NOT send: one is mid-morph,
    // the other would shrink the pill out from under the cursor that just
    // dropped it. They set main's model only — which is precisely why the
    // mirror has to be a separate field.
    for (const marker of ['state.pillRung = _dictating', 'state.pillDragging = false;\n      //']) {
      const at = WM.indexOf(marker);
      expect(at, `expected to find ${marker}`).toBeGreaterThan(-1);
      expect(WM.slice(at, at + 900)).not.toMatch(/_pushPillHover|send\('pill-hover'/);
    }
  });
});
