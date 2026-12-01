import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const WM     = read('lib/windowManager.js');
const TOKENS = read('css/overlay/01-tokens.css');
const LAYOUT = read('css/overlay/02-layout.css');
const RJS    = read('src/overlay/settings.js');
const HTML   = read('overlay.html');

/**
 * THE GREEN BUTTON ON macOS — eight builds, three of which never ran.
 *
 * The bug: fullscreen the overlay and (1) the .app keeps its 10px radius and
 * 1px border, with vibrancy-only corners showing outside it, (2) the whole
 * surface goes blue — a 0.86 tint over a Space-sized vibrancy that averages
 * the ENTIRE wallpaper, and (3) the exit animation is light grey until the
 * menu bar comes back.
 *
 * Three builds of a fix — `_macGlassForSize`, then `_updateMaxedClass` twice —
 * were registered INSIDE `if (isWin11) {` in createOverlayWindow, which is
 * why each shipped as "literally no change" on the Mac. Nothing at runtime
 * tells you a handler is in a branch that never runs; this test does.
 */

/** Index of the `}` that closes the block opened by the `{` at `openAt`.
 *  Skips comments, strings and template literals (with nested `${}`) so the
 *  braces inside the executeJavaScript templates don't skew the count. */
function closeOf(src, openAt) {
  let i = openAt, depth = 0;
  const tmpl = []; // stack of template-literal `${` depths
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { i = src.indexOf('\n', i); if (i < 0) return -1; continue; }
    if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2); if (i < 0) return -1; i += 2; continue; }
    if (c === "'" || c === '"') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
      i++; continue;
    }
    if (c === '`') {
      // walk the template, tracking ${ ... } as nested code
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') { i++; continue; }
        if (src[i] === '`') break;
        if (src[i] === '$' && src[i + 1] === '{') {
          // nested code until the matching } — recurse with the same rules
          const end = closeOf(src, i + 1);
          if (end < 0) return -1;
          i = end; continue;
        }
      }
      i++; continue;
    }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
    i++;
  }
  return -1;
}

/** Net brace depth from `openAt` (inclusive) to `stopAt` (exclusive), same
 *  skip rules. Depth 1 inside a function body = statement is at function
 *  scope, which is the property this file exists to hold — checking "not
 *  inside THIS block" only ever catches the wrapper someone already wrote. */
function depthAt(src, openAt, stopAt) {
  let i = openAt, depth = 0;
  while (i < stopAt) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { i = src.indexOf('\n', i); if (i < 0) return -1; continue; }
    if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2); if (i < 0) return -1; i += 2; continue; }
    if (c === "'" || c === '"') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
      i++; continue;
    }
    if (c === '`') {
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') { i++; continue; }
        if (src[i] === '`') break;
        if (src[i] === '$' && src[i + 1] === '{') {
          const end = closeOf(src, i + 1);
          if (end < 0) return -1;
          i = end; continue;
        }
      }
      i++; continue;
    }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    i++;
  }
  return depth;
}

const fnAt = WM.indexOf('function createOverlayWindow(store) {');
const fnEnd = closeOf(WM, WM.indexOf('{', fnAt));
const FN = WM.slice(fnAt, fnEnd + 1);
const bodyOpen = FN.indexOf('{');

const win11At  = FN.indexOf('if (isWin11) {');
const win11End = closeOf(FN, FN.indexOf('{', win11At));
const win10At  = FN.indexOf('if (isWin && !isWin11) {');
const win10End = closeOf(FN, FN.indexOf('{', win10At));

describe('the brace walker itself', () => {
  it('finds the real end of the Win11 block (cross-check, so a confused walk fails loudly)', () => {
    expect(fnAt, 'createOverlayWindow').toBeGreaterThan(-1);
    expect(fnEnd, 'createOverlayWindow closes').toBeGreaterThan(fnAt);
    expect(win11At, 'a Win11 block exists in it').toBeGreaterThan(-1);
    expect(win11End).toBeGreaterThan(win11At);
    // The last statement inside the Win11 block — if the walker lands
    // anywhere else, this fails and every "outside the block" claim below is
    // untrustworthy.
    const tail = FN.slice(win11End - 200, win11End);
    expect(tail).toMatch(/_shieldMainWindowSolid = null;/);
  });
});

describe('macOS green button: the fill class runs where macOS can reach it', () => {
  const outside = (needle) => {
    const at = FN.indexOf(needle);
    expect(at, `${needle} is in createOverlayWindow`).toBeGreaterThan(-1);
    expect(at > win11At && at < win11End, `${needle} is INSIDE if (isWin11)`).toBe(false);
    expect(at > win10At && at < win10End, `${needle} is INSIDE the Win10 branch`).toBe(false);
    // …and inside NO block at all. The two checks above only know about the
    // wrappers that exist today; a fresh `if (isMac) {` — or a SECOND
    // `if (isWin11) {` — around this code would sail past them, which is the
    // original bug with one character changed. Depth is the real property.
    expect(depthAt(FN, bodyOpen, at), `${needle} is nested inside a block, not at function scope`).toBe(1);
    return at;
  };

  it('_updateFilledClass and its registrations sit at function scope, outside every platform branch', () => {
    outside('const _updateFilledClass = ');
    outside("state.mainWindow.on('resize',            () => _updateFilledClass('resize'))");
    outside("state.mainWindow.on('enter-full-screen', () => _updateFilledClass('enter-full-screen'))");
    outside("state.mainWindow.on('leave-full-screen', () => _updateFilledClass('leave-full-screen'))");
    outside("state.mainWindow.on('maximize',          () => _updateFilledClass('maximize'))");
    outside("state.mainWindow.on('unmaximize',        () => _updateFilledClass('unmaximize'))");
    // The boot receipt too — this is the registration that emits
    // `[winmgr] filled=… (windowed, load)` on every launch, so gating it would
    // remove the one line that proves any of this is wired up.
    outside("state.mainWindow.webContents.on('did-finish-load', () => { _lastFilled = null; _updateFilledClass('load'); })");
    const decl = FN.indexOf('const _updateFilledClass = ');
    const reg  = FN.indexOf("state.mainWindow.on('resize',            () => _updateFilledClass('resize'))");
    const between = FN.slice(decl, reg);
    expect(between, 'no platform test inside the toggle itself').not.toMatch(/if \(isMac\)|if \(isWin/);
  });

  it('the old, dead registrations are gone from the Win11 block', () => {
    const w11 = FN.slice(win11At, win11End);
    expect(w11).not.toMatch(/_updateMaxedClass|_macGlassForSize\s*\(|qm-fullscreen/);
    expect(WM).not.toMatch(/_updateMaxedClass/);
  });

  it('leaves a receipt in the log — the one thing that proves it ran on a machine', () => {
    const body = FN.slice(FN.indexOf('const _updateFilledClass = '), FN.indexOf("state.mainWindow.on('resize',            () => _updateFilledClass"));
    expect(body).toMatch(/console\.log\(`\[winmgr\] filled=\$\{filled\}/);
  });

  it('detects TRUE fullscreen (the green button on a maximizable:false window), with size as a fallback', () => {
    // `maximizable: false` is what turns the green button into fullscreen.
    expect(FN).toMatch(/maximizable:\s*false/);
    const fk = FN.slice(FN.indexOf('const _fillKind = '), FN.indexOf('const _updateFilledClass = '));
    expect(fk).toMatch(/w\.isFullScreen\(\)/);
    expect(fk).toMatch(/w\.isMaximized\(\)/);
    expect(fk).toMatch(/return _boundsFillKind\(\)/);
    const bk = FN.slice(FN.indexOf('const _boundsFillKind = '), FN.indexOf('const _fillKind = '));
    expect(bk).toMatch(/screen\.getDisplayMatching\(/);
    expect(bk).toMatch(/d\.bounds/);
    expect(bk).toMatch(/d\.workArea/);
    // and, deliberately, NO style-mask query — see the transition detector.
    expect(bk).not.toMatch(/isFullScreen|isMaximized/);
  });

  it('toggles html.qm-fullscreen from the class, which the CSS keys on', () => {
    // documentElement, not body: BOTH consumers key on the root — the layout
    // rule (`html.qm-fullscreen .app`) and the token override, which also
    // needs the `[data-platform=darwin]` theme.js puts on the same element.
    expect(FN).toMatch(/document\.documentElement\.classList\.toggle\('qm-fullscreen', \$\{filled \? 'true' : 'false'\}\)/);
    expect(read('src/overlay/theme.js')).toMatch(/documentElement\.setAttribute\('data-platform'/);
    expect(TOKENS).toMatch(/\[data-platform=darwin\]\.qm-fullscreen/);
    expect(LAYOUT).toMatch(/html\.qm-fullscreen \.app\s*\{[^}]*border-radius:\s*0/);
    expect(LAYOUT).toMatch(/html\.qm-fullscreen \.app\s*\{[^}]*border:\s*none/);
  });
});

describe('macOS green button: the tint in fullscreen', () => {
  const darwinAt  = TOKENS.indexOf('[data-platform=darwin] {');
  const darwinEnd = TOKENS.indexOf('}', darwinAt);
  const darwin    = TOKENS.slice(darwinAt, darwinEnd);
  const fsRule    = /\[data-platform=darwin\]\.qm-fullscreen\s*\{([\s\S]*?)\}/.exec(TOKENS);

  it('derives from the slider value rather than fixing a number, and beats the inline style', () => {
    expect(fsRule, 'a darwin fullscreen rule exists').toBeTruthy();
    const body = fsRule[1];
    // The slider writes --bg-base INLINE on <html>; an inline style beats a
    // plain rule, which is why two builds of raising this alpha did nothing.
    // Only !important overrides it.
    expect(body).toMatch(/--bg-base:\s*rgba\(18,18,18,calc\(1 - \(1 - var\(--bg-alpha\)\) \* 0\.3\)\)\s*!important/);
    // The windowed value declares the bare alpha it derives from, ONE number.
    expect(darwin).toMatch(/--bg-alpha:\s*0\.86;/);
    expect(darwin).toMatch(/--bg-base:\s*rgba\(18,18,18,var\(--bg-alpha\)\);/);
  });

  it('every writer of the inline --bg-base also writes --bg-alpha, so fullscreen tracks the slider', () => {
    // settings.js: one writer, both paths through it (boot-tint.test.js pins
    // the paths); it derives the bare alpha from the colour it writes.
    expect(RJS).toMatch(/setProperty\('--bg-base', css\)/);
    // The bare alpha: main's explicit dark part when given (a white frost has
    // none), else read off the colour.
    expect(RJS).toMatch(/const bare = Number\.isFinite\(alpha\) \? String\(alpha\) : \(m \? m\[1\] : null\);/);
    expect(RJS).toMatch(/setProperty\('--bg-alpha', bare\)/);
    // The regex must demand a 4-component rgba — a loose `,\s*([\d.]+)\s*\)$`
    // would read the last channel as the alpha of `rgb(18,18,18)`.
    expect(RJS).toMatch(/\^rgba\\\(\\s\*\\d\+\\s\*,\\s\*\\d\+\\s\*,\\s\*\\d\+\\s\*,\\s\*\(\[\\d\.\]\+\)\\s\*\\\)\$/);
    // overlay.html's pre-stylesheet seed does the same, so the first paint of
    // a fullscreen-restored window is right too.
    const head = HTML.slice(0, HTML.indexOf('</head>'));
    expect(head).toMatch(/setProperty\('--bg-base', qmBg\)/);
    expect(head).toMatch(/setProperty\('--bg-alpha', qmA\[1\]\)/);
  });
});

describe('macOS green button: the transition shield', () => {
  const shieldAt = FN.indexOf('let _fsShieldUp = false;');
  const macAt    = FN.indexOf('if (isMac) {', shieldAt);
  const macEnd   = closeOf(FN, FN.indexOf('{', macAt));
  const SHIELD   = FN.slice(macAt, macEnd);

  it('is armed by the first resize that flips the BOUNDS between filled and windowed', () => {
    expect(shieldAt, 'shield flag').toBeGreaterThan(-1);
    // Electron has no will-enter/leave events; AppKit sets the final frame at
    // the start and animates a copy, so `resize` is the only early signal.
    expect(SHIELD).toMatch(/state\.mainWindow\.on\('resize', \(\) => \{[\s\S]*?const kind = _boundsFillKind\(\);/);
    // FILLED, not literally display-sized: a notched MacBook's fullscreen
    // frame stops below the camera housing and reads as workArea, and keying
    // on kind === 'fullscreen' left the shield dead on those machines.
    expect(SHIELD).toMatch(/const wasFilled = _lastFsKind !== null;/);
    expect(SHIELD).toMatch(/const isFilled\s+= kind !== null;/);
    expect(SHIELD).toMatch(/if \(wasFilled === isFilled\) return;/);
    expect(SHIELD, 'the strict fullscreen-only test is gone').not.toMatch(/kind === 'fullscreen'/);
    // Solid ground in the tint's colour, no fade on the way up.
    expect(SHIELD).toMatch(/_setGround\('rgb\(18,18,18\)', 0\)/);
  });

  it('does not shield a hand-drag that happens to cross the same threshold', () => {
    // The looser "filled" test costs this: dragging the window out to work-area
    // size looks like an exit/enter. AppKit hands over the destination frame in
    // ONE step (both axes, by a lot); a drag moves an edge a few px per frame.
    // Without the guard a resize with no transition to hide would flatten the
    // glass for the failsafe's full 1.8s.
    expect(SHIELD).toMatch(/Math\.abs\(bounds\.width - prev\.width\) > 64/);
    expect(SHIELD).toMatch(/Math\.abs\(bounds\.height - prev\.height\) > 64/);
    expect(SHIELD).toMatch(/if \(!jumped\) return;/);
    // Unknown previous bounds must not swallow a real transition.
    expect(SHIELD).toMatch(/if \(prev && bounds\) \{/);
  });

  it('is released after the did-event plus a settle, with a fade, and has a failsafe', () => {
    expect(SHIELD).toMatch(/on\('enter-full-screen', \(\) => \{[^}]*_shieldOff\('entered'\)/);
    expect(SHIELD).toMatch(/on\('leave-full-screen', \(\) => \{[^}]*_shieldOff\('left'\)/);
    // The recording: the grey persists ~100ms past the did-event (until the
    // menu bar returns), so the release waits before fading.
    expect(SHIELD).toMatch(/_setGround\('transparent', 220\)/);
    expect(SHIELD).toMatch(/setTimeout\(\(\) => \{[\s\S]*?_fsShieldUp = false;/);
    expect(SHIELD).toMatch(/_shieldOff\('failsafe'\)/);
    // A stale timer must not release a shield a newer transition re-armed.
    expect(SHIELD).toMatch(/if \(tok !== _shieldTok\) return;/);
  });

  it('the vibrancy hard-reset DEFERS while the shield is up — it does not drop', () => {
    // `show` on macOS is emitted from windowDidChangeOcclusionState, which
    // flips mid-Space-switch — a null→hud rebuild there is a fresh effect view
    // with no backdrop, under the window the shield is holding steady.
    // But a Space switch is also one of the things that DETACHES the view, so
    // a plain `return` would skip the rebuild in exactly the case this
    // function exists for and leave a solid slab until the next wake/unlock.
    const hr = FN.slice(FN.indexOf('const _hardResetVibrancy = '), FN.indexOf("state.mainWindow.on('restore', _hardResetVibrancy)"));
    expect(hr).toMatch(/if \(_fsShieldUp\) \{ _vibrancyResetPending = true; return; \}/);
    expect(hr.indexOf('_vibrancyResetPending = true')).toBeLessThan(hr.indexOf('_rebuildMainGlass(win)'));
    // The shield runs it on release, while the ground is still opaque — the
    // one moment a backdrop-less view is invisible — and before the fade.
    // (Through _rebuildMainGlass, which is the null→hud reset on a vibrancy
    // window and a Liquid Glass re-apply on one with the macOS 26 trial on.)
    expect(SHIELD).toMatch(/if \(_vibrancyResetPending\) \{[\s\S]*?_rebuildMainGlass\(w\);/);
    expect(FN).toMatch(/const _rebuildMainGlass = [\s\S]*?try \{ w\.setVibrancy\(null\); w\.setVibrancy\('hud'\); \} catch \{\}/);
    expect(SHIELD.indexOf('_vibrancyResetPending = false')).toBeLessThan(SHIELD.indexOf("_setGround('transparent'"));
    // …and both flags are declared BEFORE the block that reads them (TDZ).
    expect(shieldAt).toBeLessThan(FN.indexOf('const _hardResetVibrancy = '));
    expect(FN.indexOf('let _vibrancyResetPending = false;')).toBeGreaterThan(-1);
    expect(FN.indexOf('let _vibrancyResetPending = false;')).toBeLessThan(FN.indexOf('const _hardResetVibrancy = '));
  });

  it('leaves shield receipts in the log, spelled the way the user is told to grep for them', () => {
    expect(SHIELD).toMatch(/console\.log\(`\[winmgr\] fullscreen shield ON \(\$\{why\}\)`\)/);
    expect(SHIELD).toMatch(/console\.log\(`\[winmgr\] fullscreen shield off \(\$\{why\}\)`\)/);
    expect(SHIELD).toMatch(/console\.log\('\[winmgr\] deferred vibrancy rebuild'\)/);
  });

  it('the persisted window size is never the fullscreen frame', () => {
    // `resized` fires with the whole display as the frame on the way in, so
    // without this the next launch opens screen-sized AND — now — wearing the
    // fullscreen class on a genuinely windowed window.
    const sb = FN.slice(FN.indexOf('const saveBounds = ()'), FN.indexOf('state.mainWindow.on("resized", saveBounds)'));
    expect(sb).toMatch(/isFullScreen\(\)\) return;/);
    expect(sb.indexOf('isFullScreen()')).toBeLessThan(sb.indexOf('store.set("windowBounds"'));
  });

  it('restoring the ground is a no-op against the cascade (html is transparent by stylesheet)', () => {
    expect(LAYOUT).toMatch(/html,body\{[^}]*background:transparent/);
  });
});
