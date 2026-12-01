import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const WM = readFileSync(path.join(D, 'lib/windowManager.js'), 'utf8');

/**
 * THE SNAP GRID ONLY APPEARED WHEN NOTHING WAS COVERING THE SCREEN.
 *
 * Drag the pill with a maximised app in front and no anchor chips showed; drop
 * to the desktop, or minimise everything, and they were there. The grid was
 * being shown the whole time — behind the app.
 *
 * `setAlwaysOnTop` and `setVisibleOnAllWorkspaces({visibleOnFullScreen})` get a
 * window INTO a fullscreen app's Space. Neither puts it in FRONT of the app
 * already sitting there. Only `moveTop()` does, which the pill's own housekeeping
 * knows — `_forceMacOverlayVisible` calls its per-tick moveTop "what holds the
 * pill above fullscreen apps" — and which the grid's show path never called.
 *
 * So it surfaced only where z-order didn't matter. The two drag paths failed
 * differently, which is why it looked intermittent:
 *
 *   - The PILL drag re-asserts every 20th tick of a 16ms loop, so the grid
 *     appeared ~320ms in, if the drag lasted that long.
 *   - The STRIP drag has no such tick at all, so it never appeared.
 *
 * Both call _showAnchorOverlay, so the raise belongs there and only there.
 *
 * Source assertions: this needs a live Electron main process, a real second
 * window covering the screen, and a real macOS Space.
 */

const SHOW = WM.slice(WM.indexOf('function _showAnchorOverlay'), WM.indexOf('function _hotAnchorOverlay'));

describe('the grid is raised when it is shown', () => {
  it('calls moveTop on the show path, not only on a later tick', () => {
    expect(SHOW).toMatch(/w\.moveTop\(\)/);
  });

  it('raises AFTER the Space calls, which reset window ordering', () => {
    // setAlwaysOnTop resets NSWindow.collectionBehavior (the comment block
    // above it explains the ordering); a raise before that is undone by it.
    const raise = SHOW.indexOf('w.moveTop()');
    const lastSpaceCall = SHOW.lastIndexOf('setVisibleOnAllWorkspaces');
    expect(raise).toBeGreaterThan(lastSpaceCall);
  });

  it('raises after the window is actually on screen', () => {
    expect(SHOW.indexOf('showInactive()')).toBeLessThan(SHOW.indexOf('w.moveTop()'));
  });

  it('paints the chips after raising, so nothing renders into a hidden window', () => {
    expect(SHOW.indexOf('w.moveTop()')).toBeLessThan(SHOW.indexOf('__qmSlots'));
  });
});

describe('the pill stays above its own grid', () => {
  it('raises the pill too', () => {
    expect(SHOW).toMatch(/state\.miniStripWindow;[\s\S]{0,220}?moveTop\(\)/);
  });

  it('never yanks a focused window', () => {
    // A native strip drag holds focus, and moveTop on the key window mid-drag
    // is the yank class _forceMacOverlayVisible is explicitly gated against.
    // A natively dragged window is already frontmost and needs no help.
    expect(SHOW).toMatch(/!p\.isFocused\(\)/);
  });

  it('checks the window is alive and visible first', () => {
    expect(SHOW).toMatch(/!p\.isDestroyed\(\) && p\.isVisible\(\)/);
  });
});

describe('both drag paths get it, because both go through the show path', () => {
  it('the pill drag shows the grid there', () => {
    const drag = WM.slice(WM.indexOf('function startPillDrag'), WM.indexOf('const stopDrag ='));
    expect(drag).toMatch(/_showAnchorOverlay\(/);
  });

  it('the strip drag shows the grid AND re-asserts it, which it never used to', () => {
    const strip = WM.slice(WM.indexOf("win.on('move'"), WM.indexOf("win.on('move'") + 2600);
    expect(strip).toMatch(/_showAnchorOverlay\(/);
    // It had none. The pill's loop at least re-raised periodically; this path
    // raised once and never again, so a grid that slipped behind a fullscreen
    // app during a strip drag could not climb back.
    expect(strip).toMatch(/_stripOvTick % 3/);
    expect(strip).toMatch(/ov\.moveTop\(\)/);
  });

  it('keeps the pill drag re-assert for mid-drag Space switches', () => {
    // Still needed: switch desktop halfway through a drag and the grid has to
    // come along. It just is no longer the FIRST raise.
    const drag = WM.slice(WM.indexOf('function startPillDrag'), WM.indexOf('const stopDrag ='));
    // Cadence raised 20 → 3 (~320ms → ~50ms): the pill re-raises itself every
    // 150ms and calls that what keeps it above fullscreen apps, and the grid was
    // getting a fifth of that while being the thing that disappeared.
    expect(drag).toMatch(/_ovTick % 3/);
    expect(drag).toMatch(/ov\.moveTop\(\)/);
  });
});

/**
 * …AND THE RAISE WAS NOT THE WHOLE STORY.
 *
 * With the window raised, the grid STILL did not appear over a maximised app.
 * The chips were being created and positioned correctly the whole time — they
 * were just invisible, because every one of them is `opacity: 0` until
 * `body.on` is set, and that class was added inside a requestAnimationFrame.
 *
 * A frame callback is only scheduled when the compositor believes the window is
 * visible. A maximised app in front makes this window occluded, Chromium
 * throttles the renderer, and the callback never fires. On an empty desktop
 * nothing occludes it, the frame arrives, and the grid appears — which is
 * exactly the shape of the report, and why raising the window was necessary but
 * not sufficient.
 */
describe('the reveal does not wait for a frame that may never come', () => {
  const HTML = readFileSync(path.join(D, 'anchor-overlay.html'), 'utf8');

  it('adds the reveal class without a frame callback', () => {
    // Anchored on the CALL, not the name — the comment above the fix explains
    // what it replaced, and a bare name match flags its own explanation.
    expect(HTML).not.toMatch(/requestAnimationFrame\s*\(/);
    expect(HTML).toMatch(/document\.body\.classList\.add\('on'\)/);
  });

  it('still forces the layout the transition needs to run from', () => {
    // Dropping rAF for a bare classList.add would batch the append and the
    // class into one style pass — the chips would pop in with no transition.
    // Reading offsetHeight flushes layout on this call stack instead.
    expect(HTML).toMatch(/void document\.body\.offsetHeight;/);
    expect(HTML.indexOf('offsetHeight')).toBeLessThan(HTML.indexOf("classList.add('on')"));
  });

  it('stops Chromium throttling the overlay renderer at all', () => {
    // A throttled renderer stalls the CSS transitions too, not just callbacks.
    const create = WM.slice(WM.indexOf('function _ensureAnchorOverlay'), WM.indexOf('_hookAnchorOverlayDisplayEvents();\n  const d'));
    expect(WM).toMatch(/backgroundThrottling: false/);
    expect(create.length).toBeGreaterThan(0);
  });

  it('keeps the chips invisible until the class lands, so the reveal is real', () => {
    // If this ever stops being true the bug becomes invisible rather than fixed.
    expect(HTML).toMatch(/\.slot \{[\s\S]*?opacity: 0;/);
    expect(HTML).toMatch(/body\.on \.slot \{ opacity: 1;/);
  });
});

/**
 * …AND NEITHER WINDOW FIX WAS THE CAUSE.
 *
 * The diagnostic settled it in one line:
 *
 *   [winmgr] anchor grid shown — display=1 chips=8 visible=true bounds=0,30 1440x789
 *
 * Visible, correctly sized, eight chips, on every single drag. The window was
 * never the problem. The chips were `rgba(255,255,255,0.45)` dashed hairlines
 * over a `rgba(255,255,255,0.08)` fill — white, at 45% opacity, and the apps
 * being maximised are Gmail, Docs and Safari, which are white. White on white.
 * On a dark desktop wallpaper the identical paint reads perfectly, which is
 * precisely why it looked like the grid "only shows on the desktop".
 *
 * The fix is contrast that does not depend on what is behind it, and it is the
 * same language the pill already uses for command mode and errors: rim + glow,
 * never a fill (collapsed-pill.css). A bright rim with a dark 1px contour just
 * outside it reads on any ground — the subtitle trick.
 *
 * Dropping the fill also answers the second report. A filled chip puts a panel
 * on top of whatever it covers; at the anchor the pill is already resting on,
 * that read as a second thing sitting in the middle of the pill.
 */
describe('the chips read on any background, not just a dark wallpaper', () => {
  const HTML = readFileSync(path.join(D, 'anchor-overlay.html'), 'utf8');
  const slot = HTML.slice(HTML.indexOf('  .slot {'), HTML.indexOf('body.on .slot {'));
  const hot  = HTML.slice(HTML.indexOf('body.on .slot.hot {'), HTML.indexOf('</style>'));

  it('carries a dark contour so a white rim survives a white app', () => {
    // The one line that makes it legible over Gmail. Without it the rim is
    // white-on-white and the whole grid vanishes.
    expect(slot).toMatch(/0 0 0 1px rgba\(0, 0, 0/);
    expect(hot).toMatch(/0 0 0 1px rgba\(0, 0, 0/);
  });

  it('is a rim and a glow, never a fill', () => {
    expect(slot).toMatch(/background: transparent;/);
    expect(slot).toMatch(/border: none;/);
    expect(slot).toMatch(/inset 0 0 0 1\.5px rgba\(96, 165, 250/);
    expect(slot).toMatch(/0 0 16px rgba\(59, 130, 246/);
  });

  it('lights the chosen slot by brightening the outline, not by filling it', () => {
    expect(hot).toMatch(/inset 0 0 0 2px rgba\(96, 165, 250, 1\)/);
    expect(hot).toMatch(/0 0 26px rgba\(59, 130, 246/);
    // No fill on the hot state either — an inset shadow is light, a background
    // would be the box in the middle this whole treatment exists to avoid.
    expect(hot).not.toMatch(/background: rgba/);
  });

  it('uses COMMAND MODE\'s blue, read from the pill rather than copied by eye', () => {
    // The ask was "the same blue as the command mode silhouette". Asserting the
    // relationship rather than the literals means retuning the pill's blue
    // fails here instead of silently leaving the grid on the old one.
    const PILL = readFileSync(path.join(D, 'css/collapsed-pill.css'), 'utf8');
    const cmd = PILL.slice(PILL.indexOf('.pill.mode-command.state-listening'), PILL.indexOf('.pill.mode-command.state-listening') + 260);
    const rim = cmd.match(/inset 0 0 0 1\.5px rgba\((\d+, \d+, \d+)/);
    const glow = cmd.match(/0 0 14px rgba\((\d+, \d+, \d+)/);
    expect(rim, 'command mode still has a rim to match').toBeTruthy();
    expect(glow, 'command mode still has a glow to match').toBeTruthy();
    expect(slot).toContain(`rgba(${rim[1]}`);
    expect(slot).toContain(`rgba(${glow[1]}`);
  });

  it('no longer washes a white app grey with the scrim', () => {
    // The chips no longer lean on the scrim for contrast, so it can be faint.
    const m = HTML.match(/#scrim \{[\s\S]*?background: rgba\(8, 8, 12, ([\d.]+)\)/);
    expect(m).toBeTruthy();
    expect(Number(m[1])).toBeLessThanOrEqual(0.05);
  });
});

/**
 * …AND IT WAS NEVER ON THAT SCREEN AT ALL.
 *
 * QM_GRID_DEBUG=1 paints the overlay solid red across the entire display.
 * Over a maximised app, not one pixel appeared. A contrast, z-order or
 * throttling bug cannot hide a full-screen red wash — so six fixes had been
 * aimed at the paint and the ordering of a window that was never being
 * displayed in that Space to begin with.
 *
 * The difference is one option. Every overlay in this app that DOES float over
 * a fullscreen app — the pill, the notification, the context picker — is
 * created with `type: 'panel'`. Electron turns that into an NSPanel with
 * NSWindowStyleMaskNonactivatingPanel, which is the mechanism by which a window
 * becomes a candidate for a fullscreen app's Space. A plain NSWindow never is,
 * whatever its collectionBehavior, window level, or moveTop history says — and
 * isVisible/isAlwaysOnTop/isVisibleOnAllWorkspaces all keep answering yes,
 * because they report what was asked for rather than what AppKit did.
 *
 * The grid was the only overlay without it.
 */
describe('the grid is an NSPanel, like every overlay that works', () => {
  const create = WM.slice(WM.indexOf('function _ensureAnchorOverlay'), WM.indexOf("try { w.setIgnoreMouseEvents(true); } catch {}"));

  it("carries type: 'panel' on macOS", () => {
    expect(create).toMatch(/type: 'panel'/);
  });

  it('gates it to darwin — the option is meaningless elsewhere', () => {
    expect(create).toMatch(/process\.platform === 'darwin' \? \{ type: 'panel' \}/);
  });

  it('matches the pill on the buttons AppKit would otherwise build', () => {
    // The pill's own creation note: a frameless non-activating panel that says
    // yes to either makes AppKit build a window button it cannot host.
    expect(create).toMatch(/minimizable: false/);
    expect(create).toMatch(/maximizable: false/);
  });

  it('is still click-through and unfocusable — a panel, not a participant', () => {
    expect(create).toMatch(/focusable: false/);
    expect(WM).toMatch(/w\.setIgnoreMouseEvents\(true\)/);
  });
});
