import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, readFileSync as read } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import Module from 'module';
import os from 'os';
import path from 'path';

// ── Backdrop ATTACH wiring (migration step 2) ────────────────────────────────
//
// Step 2 puts `native/qm-backdrop` on the real pill/strip window while the
// existing `_tweenWindowBounds` window morph keeps running unchanged. What can
// actually be executed on this host is executed (lib/backdrop.js and
// lib/crashLog.js are both pure-JS and load fine off-Windows); the wiring in
// `lib/windowManager.js` cannot be — it needs BrowserWindow/screen at module
// load — so that half is SOURCE-SHAPE assertions, one per regression, exactly
// as CLAUDE.md prescribes for files that can't run in the suite.
//
// The three facts these tests exist to pin:
//
//   1. attach + detach are wired (an attached composition target on a dead HWND
//      is a leak and a crash risk on logout→login, which recreates the window).
//   2. the WCA/DWM glass path is NOT applied to the strip window when the
//      backdrop owns it — two glass systems on one window is a bug already paid
//      for once (Mica compositing under acrylic).
//   3. `QM_BACKDROP=0` turns the whole step off, in ONE place.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const require = createRequire(import.meta.url);

const BACKDROP_JS = path.join(DESKTOP, 'lib', 'backdrop.js');
const CRASHLOG_JS = path.join(DESKTOP, 'lib', 'crashLog.js');
const WM_SRC = readFileSync(path.join(DESKTOP, 'lib', 'windowManager.js'), 'utf8');
const MAIN_SRC = readFileSync(path.join(DESKTOP, 'main.js'), 'utf8');
const BD_SRC = readFileSync(BACKDROP_JS, 'utf8');

/** Comments out. These files are heavily commented and the comments NAME the
 *  functions being discussed, so an ordering assertion made against raw source
 *  measures prose rather than code. */
function code(src) {
  return String(src).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
}

/** Whitespace-insensitive view — lets an assertion pin structure without
 *  pinning wrapping or indentation. */
const squeeze = (s) => String(s).replace(/\s+/g, '');

/** The body of a top-level `function name(...) { … }`, brace-matched.
 *
 *  The parameter list is SKIPPED by matching its parentheses first: a
 *  destructured options argument (`function expandStrip(store, { mode = … })`)
 *  puts a `{` before the body's, and taking the first one returns the parameter
 *  pattern instead of the function — silently, and every assertion against it
 *  then passes or fails for the wrong reason. */
function fnBody(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) return null;
  let i = src.indexOf('(', start);
  let paren = 0;
  for (; i < src.length; i++) {
    if (src[i] === '(') paren++;
    else if (src[i] === ')' && --paren === 0) { i++; break; }
  }
  const open = src.indexOf('{', i);
  if (open < 0) return null;
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(open + 1, j);
  }
  return null;
}

// ════════════════════════════════════════════════════════════════════════════
// 1. attach / detach are wired to the pill-strip window
// ════════════════════════════════════════════════════════════════════════════

describe('windowManager attaches the composition backdrop to the strip window', () => {
  it('goes through the choke point, not through native/qm-backdrop directly', () => {
    // (The single-require rule itself is pinned in surface-geometry.test.js.)
    expect(WM_SRC).toMatch(/require\(\s*['"]\.\/backdrop['"]\s*\)/);
    expect(WM_SRC).not.toMatch(/require\s*\(\s*['"][^'"]*qm-backdrop/);
  });

  it('attaches at ready-to-show, before anything else paints', () => {
    const i = WM_SRC.indexOf('win.once("ready-to-show"');
    expect(i, 'the win32 ready-to-show hook must still exist').toBeGreaterThan(-1);
    // The attach must be the FIRST thing the handler does: whether it took the
    // window is what decides if any of the WCA path below runs at all.
    // Slice the whole handler, not a fixed byte window — every comment added
    // here has broken a hard-coded 400/900 and the invariant is about ORDER.
    const head = code(WM_SRC.slice(i, WM_SRC.indexOf('WS_EX_NOACTIVATE', i)));
    expect(head).toMatch(/_attachBackdrop\(\)/);
    expect(head.indexOf('_attachBackdrop()')).toBeLessThan(head.indexOf('_applyWcaForViewMode()'));
    // …and the composition glass is shaped right after the attach, on BOTH
    // platforms, before the Windows-only early return.
    expect(head.indexOf('_attachBackdrop()')).toBeLessThan(head.indexOf('_applyNativeGlassForViewMode()'));
    expect(head.indexOf('_applyNativeGlassForViewMode()')).toBeLessThan(head.indexOf("startsWith('win')"));
  });

  it('asks for acrylic, kills Mica, disables DWM rounding, and passes an EXPLICIT shape', () => {
    const i = WM_SRC.indexOf('backdrop.attach(win, {');
    expect(i, 'backdrop.attach(win, …) must exist').toBeGreaterThan(-1);
    const call = WM_SRC.slice(i, WM_SRC.indexOf('});', i));
    expect(call).toMatch(/material:\s*'acrylic'/);
    // Mica paints the whole window rect UNDER our layer (the "white box"), and
    // DWM's rounding would clip/outline the window rect on top of our shape.
    expect(call).toMatch(/killSystemBackdrop:\s*true/);
    expect(call).toMatch(/disableDwmRounding:\s*true/);
    // A fresh RectangleClip is all-zero and would clip the visual away — which
    // looks exactly like the addon failing to load. Never rely on the default.
    expect(call).toMatch(/shape:\s*\{[^}]*x:\s*0[^}]*y:\s*0[^}]*\}/);
  });

  it('states the material explicitly after a successful attach', () => {
    expect(WM_SRC).toMatch(/backdrop\.setMaterial\(win,\s*'acrylic'\)/);
  });

  it('decides via isNativeShape — never by re-deriving the platform', () => {
    // The shim folds platform + kill switch + module load + opt-out + per-window
    // attach success into ONE stable answer. A second derivation can disagree
    // with it mid-morph, which strands the window between two engines.
    expect(WM_SRC).toMatch(/backdrop\.isNativeShape\(win\)/);
    expect(WM_SRC).not.toMatch(/backdrop\.isSupported/);
  });

  it('falls back to the WCA path when attach fails — the strip is never left bare', () => {
    const i = WM_SRC.indexOf('win.once("ready-to-show"');
    const head = code(WM_SRC.slice(i, WM_SRC.indexOf('WS_EX_NOACTIVATE', i)));
    // _killSystemBackdrop is the old path's first move; it must still run when
    // the backdrop did NOT take the window.
    expect(head).toMatch(/if\s*\(!_native\)\s*_killSystemBackdrop\(win\)/);
    // …and the verdict is read back off the shim, not off attach()'s own `ok`,
    // so a "successful" attach on a disabled engine can't be believed.
    const attachFn = WM_SRC.slice(WM_SRC.indexOf('const _attachBackdrop'), WM_SRC.indexOf('win.once("ready-to-show"'));
    expect(attachFn).toMatch(/const native = backdrop\.isNativeShape\(win\)/);
  });
});

describe('the collapsed glass shape is reconciled against the real window', () => {
  // REGRESSION: a ~300x130 rounded acrylic slab appeared where the pill should
  // be, intermittently. The capsule was applied only from collapseStrip's tween
  // callback — but _tweenWindowBounds drops the pending step when a new tween
  // supersedes it, and the callback early-returns if the view mode flipped
  // mid-flight. Either path left the PANEL's full-window shape on a
  // pill-sized window until the 3s guard happened to tick.
  it("re-applies the capsule from the window's own resize event", () => {
    const i = WM_SRC.indexOf("win.on('resize'");
    expect(i, 'the strip resize handler must still exist').toBeGreaterThan(-1);
    const body = WM_SRC.slice(i, i + 1800);
    expect(body).toMatch(/_applyCollapsedGlass\(win\)/);
    // Only while collapsed — the expanded window legitimately holds the
    // full-window panel shape.
    expect(squeeze(body)).toMatch(/state\.pillViewMode!=='expanded'/);
  });

  it('is safe to call repeatedly — the applier is the one that decides', () => {
    // The reconcile is unconditional at the call site on purpose; every guard
    // (backdrop owns the window, not expanded, not mid-morph) lives behind
    // _applyCollapsedGlass so there is exactly one place they can drift.
    //
    // The mid-morph guard is the OUTER function and the shape work is the inner
    // one, because the morph's own settle is the single caller that must run
    // while state.stripMorphing is still set — the flag is now held until after
    // the settling setBounds so those resizes stay invisible to this very
    // handler. Everyone else gets the guard.
    const outer = code(fnBody(WM_SRC, '_applyCollapsedGlass'));
    const inner = code(fnBody(WM_SRC, '_setCollapsedGlass'));
    expect(outer).toMatch(/state\.stripMorphing\) return false/);
    expect(outer).toMatch(/_setCollapsedGlass\(win, boundsOverride, opts\)/);
    expect(inner).toMatch(/backdrop\.isNativeShape\(win\)/);
    expect(inner).toMatch(/pillViewMode === 'expanded'/);
    // …and the inner one must NOT re-check the morph flag, or the settle can
    // never apply the capsule.
    expect(inner).not.toMatch(/stripMorphing/);
  });
});

describe('windowManager detaches it again', () => {
  it("detaches in the strip window's 'closed' handler", () => {
    const i = WM_SRC.indexOf("win.on('closed', () => {\n    // Release the composition target");
    expect(i, "the pill window's closed handler must detach").toBeGreaterThan(-1);
    expect(WM_SRC.slice(i, i + 700)).toMatch(/backdrop\.detach\(win\)/);
  });

  it('detaches in destroyPillWindow — the logout path that recreates the window', () => {
    const body = code(fnBody(WM_SRC, 'destroyPillWindow'));
    expect(body).toBeTruthy();
    expect(body).toMatch(/backdrop\.detach\(/);
    // Before close(), while the HWND is still alive.
    expect(body.indexOf('backdrop.detach(')).toBeLessThan(body.indexOf('.close()'));
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. one glass engine per window — no WCA on the backdrop path
// ════════════════════════════════════════════════════════════════════════════

describe('WCA/DWM glass is NOT applied to the strip window on the native path', () => {
  it('_applyStripClipRegion bails out first (this also covers ipc/strip.js)', () => {
    const body = code(fnBody(WM_SRC, '_applyStripClipRegion'));
    expect(body).toMatch(/if \(backdrop\.isNativeShape\(win\)\) return;/);
    // The gate must precede BOTH native calls, not sit between them.
    expect(body.indexOf('isNativeShape')).toBeLessThan(body.indexOf('_applyWcaAccentPolicy'));
    expect(body.indexOf('isNativeShape')).toBeLessThan(body.indexOf('_applyDwmRoundedCorners'));
  });

  it('_applyRoundedRegion bails out first too', () => {
    const body = code(fnBody(WM_SRC, '_applyRoundedRegion'));
    expect(body).toMatch(/if \(backdrop\.isNativeShape\(win\)\) return;/);
    expect(body.indexOf('isNativeShape')).toBeLessThan(body.indexOf('_applyWcaAccentPolicy'));
  });

  it('the view-mode applier — and therefore its 3s guard and its show hook — bails out', () => {
    const i = WM_SRC.indexOf('\n    _applyWcaForViewMode = () => {');
    expect(i).toBeGreaterThan(-1);
    const body = code(WM_SRC.slice(i, WM_SRC.indexOf('};', i)));
    // The invariant is "the native path never reaches the WCA calls" — not the
    // literal shape of the bail-out. The native branch may do work of its own
    // first (it currently toggles the backdrop MATERIAL, so a full-window
    // backdrop doesn't paint glass across the collapsed pill window) as long as
    // it returns before any WCA/DWM call.
    // The native branch now lives in _applyNativeGlassForViewMode, shared with
    // macOS — it was composition logic sitting inside the win32 gate, which is
    // why macOS never got it. The applier delegates and bails on a truthy return.
    expect(body).toMatch(/if \(_applyNativeGlassForViewMode\(\)\) return;/);
    expect(body.indexOf('_applyNativeGlassForViewMode')).toBeLessThan(body.indexOf('_applyWcaAccentPolicy'));
    const nativeBranch = body.slice(0, body.indexOf('_applyWcaAccentPolicy'));
    expect(nativeBranch).not.toMatch(/_applyWcaAccentPolicy|_clearWcaAccentPolicy|_applyDwmRoundedCorners|_killSystemBackdrop/);
    // …and the shared function is the ONE place that decides, so there is a
    // single verdict rather than a copy per platform.
    const shared = WM_SRC.slice(WM_SRC.indexOf('const _applyNativeGlassForViewMode'));
    const sharedBody = shared.slice(0, shared.indexOf('\n  };'));
    expect(sharedBody).toMatch(/backdrop\.isNativeShape\(win\)/);
    expect(sharedBody).toMatch(/state\.stripMorphing/);
    expect(sharedBody).toMatch(/_applyCollapsedGlass\(win\)/);
    // The interval keeps calling it: the verdict CAN go false at runtime (the
    // tray kill switch detaches), and the guard is what puts WCA glass back
    // rather than leaving the strip bare.
    expect(WM_SRC).toMatch(/setInterval\(\(\) => \{[\s\S]{0,300}?_applyWcaForViewMode\(\)/);
  });

  it('the expand glass call is gated', () => {
    const line = WM_SRC.split('\n').find((l) => l.includes("_applyDwmRoundedCorners(win, true)"));
    expect(line).toBeTruthy();
    expect(line).toMatch(/!backdrop\.isNativeShape\(win\)/);
  });

  it('the collapse glass call is gated', () => {
    const line = WM_SRC.split('\n').find((l) => l.includes('_clearWcaAccentPolicy(win)') && l.includes('win32'));
    expect(line).toBeTruthy();
    expect(line).toMatch(/!backdrop\.isNativeShape\(win\)/);
  });

  it('the strip resize handler re-applies through the gated helper only', () => {
    // `resized` must not reach _applyWcaAccentPolicy by any other route.
    const i = WM_SRC.indexOf("win.on('resized', () => {");
    const body = code(WM_SRC.slice(i, WM_SRC.indexOf("\n  });", i)));
    expect(body).toMatch(/_applyStripClipRegion\(win\)/);
    expect(body).not.toMatch(/_applyWcaAccentPolicy/);
  });

  it("leaves macOS's vibrancy choreography completely alone", () => {
    // isNativeShape is false off win32 by construction, so gating the darwin
    // branches would be dead code that only obscures the mac path.
    expect(WM_SRC).toMatch(/if \(process\.platform === 'darwin'\) _setStripVib\(win, 'hud'\);/);
    expect(WM_SRC).toMatch(/if \(process\.platform === 'darwin'\) _setStripVib\(win, null\);/);
    for (const line of WM_SRC.split('\n')) {
      if (line.includes('_setStripVib(')) expect(line).not.toMatch(/isNativeShape/);
    }
  });

  it('leaves the dashboard / onboarding / picker / magic-dot acrylic users untouched', () => {
    // They share the low-level helpers; those must stay ungated so a window
    // that never attached keeps behaving exactly as it did.
    for (const fn of ['_applyWcaAccentPolicy', '_killSystemBackdrop', '_applyDwmRoundedCorners']) {
      expect(code(fnBody(WM_SRC, fn))).not.toMatch(/isNativeShape/);
    }
    expect(WM_SRC).toMatch(/applyAcrylic:\s*\(win, opts\) =>/);
  });

  it('the FALLBACK is an instant snap — the old window tween is DELETED', () => {
    // THE INVARIANT, restated for the Mercury era: the composition morph is now
    // the ONE animation. The old per-frame window-bounds tween — which macOS,
    // Windows 10, QM_BACKDROP=0, a missing addon and the kill switch used to run
    // byte for byte — is GONE. On every one of those non-native paths
    // `_mercuryFor` returns null and `_runSurfaceMorph`'s `else` branch now
    // SNAPS the window straight to the target (an instant, clean cut is strictly
    // better than the stutter the tween produced on a multi-monitor desktop).
    // `backdrop.isNativeShape(win)` is still the one gate.
    const driverBody = code(fnBody(WM_SRC, '_runSurfaceMorph'));
    expect(code(WM_SRC), 'the tween engine must be deleted').not.toMatch(/_tweenWindowBounds/);
    expect(code(WM_SRC), 'the tween timing const must be deleted').not.toMatch(/\bMORPH_MS\b/);
    expect(code(WM_SRC), 'the tween frame clock must be deleted').not.toMatch(/\b_frameMs\b/);
    // The non-native fallback is the instant setBounds + settle.
    expect(WM_SRC).toMatch(/_settled\('instant'\)/);
    expect(squeeze(driverBody)).toContain("else{try{win.setBounds(to);}catch{}_settled('instant');}");
    // The composition morph IS animateShape now (see the MERCURY describe
    // below). What keeps the split honest is that it appears exactly TWICE, and
    // each is a state transition rather than a per-frame update — which is the
    // property this test actually protects:
    //   _runMercury          the 5-key-frame pill<->strip character
    //   _setCollapsedGlass   a 2-frame rung change, easing on the SAME curve and
    //                        duration as the CSS ladder so the glass and the box
    //                        cannot be two differently-sized capsules for half a
    //                        second (which is exactly what was reported).
    expect((WM_SRC.match(/backdrop\.animateShape\(/g) || []).length).toBe(2);
    expect(code(fnBody(WM_SRC, '_runMercury'))).toMatch(/backdrop\.animateShape\(win,/);
    expect(code(fnBody(WM_SRC, '_setCollapsedGlass'))).toMatch(/backdrop\.animateShape\(win,/);
    // The rung ease must mirror the CSS ladder, or it re-creates the mismatch it
    // exists to remove. Keep both in step with css/surface-morph.css.
    expect(WM_SRC).toMatch(/const LADDER_MS = 300;/);
    expect(WM_SRC).toMatch(/const LADDER_EASE = \[0\.33, 0\.66, 0\.4, 1\];/);
    const css = readFileSync(path.join(DESKTOP, 'css', 'surface-morph.css'), 'utf8');
    // The ladder has its OWN curve (the content fades and the panel's rise
    // keep --qm-ease): a gentler .30s ease-out, see pill-hover-smooth.test.js.
    expect(css).toMatch(/width\s+\.30s var\(--qm-ladder-ease\)/);
    expect(css).toMatch(/--qm-ladder-ease:\s*cubic-bezier\(\.33, \.66, \.4, 1\)/);
    expect(css).toMatch(/--qm-ease:\s*cubic-bezier\(\.22, 1, \.36, 1\)/);
    // Nothing may shape or animate the backdrop from inside the surviving rect
    // maths the fallback still depends on: every setShape call site is a state
    // transition, not a per-frame update.
    for (const fn of ['_barRect', '_surfaceRect', '_panelBoundsFromPill']) {
      const b = code(fnBody(WM_SRC, fn)) || '';
      expect(b, `${fn} must stay free of the composition engine`).not.toMatch(/setShape|animateShape|backdrop\./);
    }
    // The expanded shape stays the exact static literal it always was: it
    // carries the panel's corner radius so the glass arc matches the CSS arc
    // (a square glass under a 24px panel leaves bare crescents in the corners).
    const statics = WM_SRC.match(/backdrop\.setShape\(win,\s*\{[^}]*\}\s*\)/g) || [];
    expect(statics.length, 'the full-window panel shape must still be set').toBeGreaterThan(0);
    for (const call of statics) {
      expect(call, `an inline setShape literal must be the panel shape: ${call}`)
        .toMatch(/\{\s*x:\s*0,\s*y:\s*0,\s*radius:\s*PANEL_RADIUS\s*\}/);
    }
    // The collapsed shape is the ONLY computed one, it is built by the
    // unit-tested geometry module rather than inline arithmetic, and it is
    // applied from _setCollapsedGlass — not from the tween.
    const glass = code(fnBody(WM_SRC, '_setCollapsedGlass'));
    expect(glass).toMatch(/backdrop\.setShape\(win,\s*shape\)/);
    expect(glass).toMatch(/_collapsedGlassShape\(/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2b. the COLLAPSED pill's glass — shaped to the pill, not to the window
// ════════════════════════════════════════════════════════════════════════════
//
// The collapsed window is a mostly-empty 300x130 rect whose visible pill is a
// small CSS element, so a full-bleed backdrop paints acrylic across the whole
// thing (which is why the material used to be forced to 'none' here). The pill
// gets real glass by giving the composition clip the PILL's shape — and the
// pill's shape is not one rect, it is a size ladder the renderer reports live.

describe('the collapsed pill gets acrylic, clipped to its own capsule', () => {
  const glassFn = code(fnBody(WM_SRC, '_setCollapsedGlass'));
  const shapeFn = code(fnBody(WM_SRC, '_collapsedGlassShape'));

  it('no longer blanks the material while collapsed', () => {
    // The old stopgap. Its return is the whole point of this change.
    expect(WM_SRC).not.toMatch(/setMaterial\(win,\s*'none'\)/);
    expect(glassFn).toMatch(/backdrop\.setMaterial\(win,\s*'acrylic'\)/);
    expect(glassFn).toMatch(/backdrop\.setShape\(win,\s*shape\)/);
    // Material BEFORE shape: material is the one property a shape refresh does
    // not re-assert, and the collapsed path is reached from expand's state.
    expect(glassFn.indexOf('setMaterial')).toBeLessThan(glassFn.indexOf('setShape'));
  });

  it('decides on isNativeShape alone — never on process.platform', () => {
    expect(glassFn).toMatch(/if \(!backdrop\.isNativeShape\(win\)\) return false;/);
    expect(glassFn).not.toMatch(/process\.platform/);
    expect(shapeFn).not.toMatch(/process\.platform/);
  });

  it('is inert while expanded, and while a morph is running for everyone but the settle', () => {
    // Expanded is the full-window shape; a morph owns the window's box for its
    // ~500-620ms and the surface fills it, so a capsule clip there would punch
    // a pill-sized hole in a panel-sized window — or, under Mercury, stomp a
    // running animateShape.
    expect(glassFn).toMatch(/state\.pillViewMode === 'expanded'\) return false/);
    expect(code(fnBody(WM_SRC, '_applyCollapsedGlass'))).toMatch(/state\.stripMorphing\) return false/);
  });

  it('builds the shape from surfaceGeometry — no inline geometry in windowManager', () => {
    expect(WM_SRC).toMatch(/require\(\s*['"]\.\/surfaceGeometry['"]\s*\)/);
    for (const fn of ['shapeForRung', 'toWindowSpace', 'radiusFor', 'inflate']) {
      expect(shapeFn, `_collapsedGlassShape must go through surfaceGeometry.${fn}`)
        .toMatch(new RegExp(`surfaceGeometry\\.${fn}\\(`));
    }
    // SCREEN → WINDOW is the conversion that must not be hand-rolled: every
    // rect windowManager computes is in screen space and the clip is not.
    expect(shapeFn).toMatch(/surfaceGeometry\.toWindowSpace\([\s\S]*?bounds\)/);
    // The radius is the module's stadium clamp, not a literal.
    expect(shapeFn).toMatch(/radius:\s*surfaceGeometry\.radiusFor\(/);
    expect(shapeFn).not.toMatch(/radius:\s*\d/);
  });

  it('follows the RUNG — the pill changes size constantly', () => {
    expect(shapeFn).toMatch(/state\.pillRung/);
    // An unknown rung (and 'panel') must fall back to the resting bar, never to
    // the window: RUNGS is the collapsed ladder and has no 'panel' entry.
    expect(shapeFn).toMatch(/surfaceGeometry\.RUNGS\[/);
    expect(squeeze(shapeFn)).toMatch(/:'bar'/);
  });

  it('is re-applied everywhere the capsule can move', () => {
    // The rung report is the primary hook…
    const pillIpc = readFileSync(path.join(DESKTOP, 'ipc', 'pill.js'), 'utf8');
    const rung = pillIpc.slice(pillIpc.indexOf('ipcMain.on("pill-rung"'));
    expect(rung.slice(0, 800)).toMatch(/windowManager\.refreshPillGlass\(!!\(r && r\.live\)\)/);
    expect(WM_SRC).toMatch(/function refreshPillGlass\(snapLive\)/);
    expect(WM_SRC).toMatch(/^\s*refreshPillGlass,$/m);   // exported
    // …and `pill-busy-width` asks for a WINDOW and nothing else. It used to
    // ALSO write the rung's width, because paintBusyWidth changed the box
    // without re-reporting — which made it a second reporter of "how wide is
    // the pill", disagreeing with the first by construction: the value on this
    // channel is `windowWidthFor(want)`, deliberately WIDER than the pill, so
    // every mirror traced a capsule wider than the box.
    const busy = code(pillIpc.slice(pillIpc.indexOf('ipcMain.on("pill-busy-width"')));
    expect(squeeze(busy.slice(0, 400))).not.toMatch(/state\.pillRung=\{/);
    expect(squeeze(busy.slice(0, 400))).toMatch(/setPillBusyWidth\(w\)/);
    for (const fn of ['setPillBusyWidth', 'resetPillWidth']) {
      expect(code(fnBody(WM_SRC, fn))).toMatch(/_applyCollapsedGlass\(/);
    }
    // …display/DPI changes move the clip out from under the pill (the native
    // layer resolves DIPs at the live scale).
    const resnapStart = WM_SRC.indexOf('const resnap = () =>');
    const resnap = WM_SRC.slice(resnapStart, WM_SRC.indexOf('screen.on(\'display-removed\'', resnapStart));
    expect(resnap).toMatch(/_applyCollapsedGlass\(/);
    // …and the collapse settle, which is where the panel's glass becomes the
    // pill's. It goes through the un-guarded applier because the morph flag is
    // deliberately still set at that point (see MORPH_SETTLE_HOLD_MS).
    expect(squeeze(WM_SRC)).toContain('_setCollapsedGlass(win,want)');
  });

  it('expand releases the capsule BEFORE the window is resized — on BOTH engines', () => {
    // The clip is window-relative, so whatever the window's box becomes, a
    // stale capsule clip sits almost entirely outside it and the glass blinks
    // out for the first frames of every open. The two engines resize to
    // different boxes and therefore release it differently — this pins both.
    //
    // The ORDERING is now structural rather than textual: both directions run
    // through _runSurfaceMorph, whose `beforeBox` hook is by construction
    // everything that happens before the window's box is touched. So the
    // release lives in expandStrip's beforeBox, and the driver holds the only
    // box-sizing statements.
    const expandSrc = code(fnBody(WM_SRC, 'expandStrip'));
    const driver = code(fnBody(WM_SRC, '_runSurfaceMorph'));

    const before = expandSrc.slice(expandSrc.indexOf('beforeBox:'), expandSrc.indexOf('afterBox:'));
    expect(before, "expandStrip must have a beforeBox hook").toBeTruthy();

    // FALLBACK: setBounds(from) makes the window the pill's own rect, so the
    // capsule is swapped for the full-bleed panel shape first.
    expect(before).toMatch(/backdrop\.setShape\(win, \{ x: 0, y: 0, radius: PANEL_RADIUS \}\)/);
    expect(before).toMatch(/backdrop\.isNativeShape\(win\)/);
    // …and it is skipped under Mercury, whose own key frame 0 is the release.
    expect(squeeze(before)).toContain('if(!mercury&&backdrop.isNativeShape(win))');

    // The driver runs beforeBox, THEN sizes the box — and those are the only
    // two ways a morph moves the window.
    const hook = driver.indexOf('h.beforeBox(mercury)');
    const stage = driver.indexOf('_startMercuryStage(win, mercury)');
    const tween = driver.indexOf('win.setBounds(from)');
    expect(hook).toBeGreaterThan(-1);
    expect(stage, 'the driver must stage the window under Mercury').toBeGreaterThan(hook);
    expect(tween, 'the driver must start the tween at `from`').toBeGreaterThan(hook);

    // MERCURY: the window becomes the STAGE, not `from`, and the release is
    // key frame 0 expressed in STAGE coordinates — see _startMercuryStage.
    const stageSrc = code(fnBody(WM_SRC, '_startMercuryStage'));
    expect(stageSrc).toMatch(/win\.setBounds\(\{ x: s\.x, y: s\.y, width: s\.width, height: s\.height \}\)/);
    expect(stageSrc).toMatch(/backdrop\.setShape\(win, shape\)/);
    expect(stageSrc.indexOf('setBounds')).toBeLessThan(stageSrc.indexOf('setShape'));
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2c. MERCURY — the morph itself, on the composition path
// ════════════════════════════════════════════════════════════════════════════
//
// The composition clip removed the reason the WINDOW had to be the shape, so
// the morph moved onto it: main sizes the window ONCE to a STAGE big enough for
// every key frame (a neck 2.4x taller than the pill, a flood 4% past the panel)
// and hands the whole character to the DWM compositor in one `animateShape`.
// The DOM rides the identical curve as a `clip-path` WAAPI animation driven by
// the SAME key frames, shipped in the 'begin' payload.
//
// Everything here is scoped to the Mercury functions on purpose: the fallback
// contract above asserts the window tween is untouched, and these must not be
// satisfiable by anything in it.

describe('MERCURY — the pill ⇄ strip morph on the composition path', () => {
  const expandSrc = code(fnBody(WM_SRC, 'expandStrip'));
  const collapseSrc = code(fnBody(WM_SRC, 'collapseStrip'));
  // ONE IMPLEMENTATION, BOTH DIRECTIONS. Everything that touches the window's
  // box, the morph flag, the `surface-morph` messages, the engine choice and
  // the settle ordering lives in _runSurfaceMorph; expandStrip/collapseStrip
  // supply only the direction-specific hooks. A second copy is exactly what let
  // collapse keep the pre-Mercury settle while expand grew every fix.
  const driverSrc = code(fnBody(WM_SRC, '_runSurfaceMorph'));
  const specSrc = code(fnBody(WM_SRC, '_mercurySpec'));
  const forSrc = code(fnBody(WM_SRC, '_mercuryFor'));
  const stageSrc = code(fnBody(WM_SRC, '_startMercuryStage'));
  const runSrc = code(fnBody(WM_SRC, '_runMercury'));
  const payloadSrc = code(fnBody(WM_SRC, '_mercuryPayload'));

  it('runs as ONE animateShape carrying a key-frame list', () => {
    // Not four chained two-key-frame legs on JS timers: each
    // InsertKeyFrame(1.0, …, ease) shapes its segment as a COMPLETE curve, so
    // that would be four ease-outs in a row plus four timer seams.
    expect(runSrc).toMatch(/backdrop\.animateShape\(win,/);
    // The frame-0 drop is now gated on the ENGINE (Core Animation refuses
    // keyTimes[0] != 0; Windows Composition needs the absence to resume from the
    // live value), but it is still ONE animateShape carrying one frame list.
    expect(squeeze(runSrc)).toMatch(/const_dropZero=spec\.resume&&!backdrop\.capabilities\(\)\.requiresFrameAtZero/);
    expect(squeeze(runSrc)).toMatch(/const_frames=_dropZero\?spec\.glass\.slice\(1\):spec\.glass/);
    expect(squeeze(runSrc)).toMatch(/ms:spec\.ms/);
    expect(squeeze(runSrc)).toMatch(/easing:spec\.easing/);
  });

  it('decides on isNativeShape alone — never on process.platform', () => {
    expect(specSrc).toMatch(/if \(!backdrop\.isNativeShape\(win\)\) return (?:null|_bail\()/);
    expect(specSrc).not.toMatch(/process\.platform/);
    expect(forSrc).not.toMatch(/process\.platform/);
    // A null spec is the fallback signal, and the ONE dispatch site honours it
    // for both directions: Mercury when the spec is present, an instant snap when
    // it is null (the old window tween is gone).
    expect(squeeze(driverSrc)).toContain("else{try{win.setBounds(to);}catch{}_settled('instant');}");
    expect(squeeze(driverSrc)).toContain('if(mercury){_runMercury(win,mercury');
    // …and neither caller may still hold a private copy of that dispatch.
    for (const [label, src] of [['expandStrip', expandSrc], ['collapseStrip', collapseSrc]]) {
      expect(src, `${label} must not run its own engine dispatch`).not.toMatch(/_tweenWindowBounds\(/);
      expect(src, `${label} must not run its own Mercury dispatch`).not.toMatch(/_runMercury\(/);
      expect(src, `${label} must go through the shared driver`).toMatch(/_runSurfaceMorph\(win, '(expand|collapse)'/);
    }
  });

  it('THE WINDOW IS SIZED ONCE AND NOT TWEENED', () => {
    // Requirement one. `_startMercuryStage` holds the only setBounds of the
    // whole morph, and it has no clock of any kind.
    expect((stageSrc.match(/setBounds\(/g) || []).length).toBe(1);
    expect(stageSrc).not.toMatch(/setTimeout|setInterval|requestAnimationFrame|hrtime|_frameMs/);
    // Both directions stage the window before starting the animation — through
    // the one driver, which is also the only place either of them sizes it.
    expect(squeeze(driverSrc)).toContain('if(mercury)_startMercuryStage(win,mercury)');
    for (const [label, src] of [['expandStrip', expandSrc], ['collapseStrip', collapseSrc]]) {
      expect(src, `${label} must not stage the window itself`).not.toMatch(/_startMercuryStage\(/);
    }
    // …and the whole morph then runs on exactly ONE timer: the settle. Nothing
    // in this process runs per frame. The QM_MORPH_PROBE diagnostic block adds
    // sampling timers, but they are env-gated (off by default) and PASSIVE —
    // they read the mask, they never drive it — so they are excluded from the
    // count that guards the morph's own clock.
    const runNoProbe = runSrc.replace(/if \(process\.env\.QM_MORPH_PROBE[\s\S]*?\n {6}\}\n/, '');
    expect((runNoProbe.match(/setTimeout\(/g) || []).length).toBe(1);
    expect(squeeze(runNoProbe)).toContain('}, spec.ms);'.replace(/\s+/g, ''));
    // The probe MUST stay env-gated, or it fires three reads on every morph.
    expect(runSrc).toMatch(/process\.env\.QM_MORPH_PROBE === '1'/);
    // …and the real bounds are restored only after it lands: the ONLY setBounds
    // either direction owns is inside its `settle` hook, which the driver runs
    // after the animation is over and while the morph flag is still held.
    expect(squeeze(expandSrc)).toContain('settle:(mercury)=>{');
    expect(squeeze(expandSrc)).toContain('win.setBounds(to)');
    expect(squeeze(collapseSrc)).toContain('settle:(mercury)=>{');
    for (const [label, src] of [['expandStrip', expandSrc], ['collapseStrip', collapseSrc]]) {
      const settle = src.slice(src.indexOf('settle: (mercury)'));
      const outside = src.slice(0, src.indexOf('settle: (mercury)'));
      expect((settle.match(/win\.setBounds\(/g) || []).length,
        `${label}'s settle is the only place it lands the window`).toBeGreaterThan(0);
      expect(outside, `${label} must not resize the window before the settle`)
        .not.toMatch(/win\.setBounds\(/);
    }
  });

  it('takes every number from the unit-tested geometry module', () => {
    expect(specSrc).toMatch(/surfaceGeometry\.morphStageRect\(/);
    expect(specSrc).toMatch(/surfaceGeometry\.mercuryKeyframes\(/);
    expect(forSrc).toMatch(/surfaceGeometry\.mercuryAt\(/);
    // The character's multipliers live in ONE table (surfaceGeometry
    // MERCURY_STEPS). A stray 2.40/1.04/0.44 here is a second copy that will
    // drift away from the stage that was sized for it.
    for (const [label, src] of [['_mercurySpec', specSrc], ['expandStrip', expandSrc], ['collapseStrip', collapseSrc]]) {
      expect(src, `${label} must not re-type Mercury's multipliers`).not.toMatch(/2\.40?\b|1\.04|0\.44|0\.86|1\.02/);
    }
    // …and neither may the duration or the curve.
    expect(specSrc).not.toMatch(/620/);
    expect(runSrc).not.toMatch(/620/);
    // The resume duration comes from the active character's own resumeMs, not a
    // hardcoded number — so switching character (QM_MORPH) carries through to
    // interrupts too.
    expect(forSrc).toMatch(/surfaceGeometry\.characterFor\(_char\)\.resumeMs/);
  });

  it('ONE SOURCE OF TRUTH: main computes the frames, the renderer receives them', () => {
    // Requirement two. CSS transitions cannot express five key frames, so the
    // renderer runs a WAAPI animation — off THESE numbers, not its own.
    expect(payloadSrc).toMatch(/frames: spec\.css/);
    expect(payloadSrc).toMatch(/fade: spec\.fade/);
    expect(payloadSrc).toMatch(/ms: spec\.ms/);
    expect(payloadSrc).toMatch(/easing: spec\.cssEasing/);
    expect(payloadSrc).toMatch(/stage: \{ w: spec\.stage\.width, h: spec\.stage\.height \}/);
    expect(payloadSrc).toMatch(/engine: 'mercury'/);
    // Both morphs ship it, and on the deferred channel — a bare send that lands
    // while the renderer is still loading is dropped forever.
    // ONE send site, shared by both directions, on the deferred channel — a
    // bare send that lands while the renderer is still loading is dropped
    // forever.
    expect(squeeze(driverSrc))
      .toMatch(/_sendWhenLoaded\(win,'surface-morph',mercury\?_mercuryPayload\(mercury,mode/);
    for (const [label, src] of [['expandStrip', expandSrc], ['collapseStrip', collapseSrc]]) {
      expect(src, `${label} must not build its own morph payload`).not.toMatch(/_mercuryPayload\(/);
    }
    // The renderer must not invent geometry of its own.
    const RENDERER = readFileSync(path.join(DESKTOP, 'src', 'strip', 'ipc-handlers.js'), 'utf8');
    const merc = code(RENDERER.slice(RENDERER.indexOf('const _mercStart ='), RENDERER.indexOf('const _PIN =')));
    // THE CLIP IS STATIC NOW, and that is the point. clip-path is not a
    // compositor-animatable property in Chromium, so animating it ran the DOM
    // half of the morph on the RENDERER'S MAIN THREAD while the glass ran on the
    // OS compositor — two halves of one motion with different frame-rate
    // ceilings. The content fade holds opacity at zero through the whole narrow
    // phase, so that animation was clipping nothing visible anyway.
    expect(merc, 'the clip must not animate — it is main-thread work').not.toMatch(/surface\.animate\(/);
    expect(merc).toMatch(/surface\.style\.clipPath =/);
    // Opacity IS composited, and it is the only thing left animating here.
    expect(merc).toMatch(/layer\.animate\(/);
    expect(merc).toMatch(/duration: ms/);
    expect(merc, 'the renderer must not re-type the duration').not.toMatch(/620|380/);
    expect(merc, 'the renderer must not re-type the curve').not.toMatch(/cubic-bezier/);
    // An effect-level easing would re-map the timeline ON TOP of the
    // per-key-frame curves, applying Mercury twice — the compositor has no such
    // notion, so the two engines would part company on the first segment.
    expect((merc.match(/easing: 'linear'/g) || []).length).toBe(1);
  });

  it('the GLASS LEADS THE CONTENT — the compositor gets the inflated list', () => {
    // Requirement three. `glass` is `css` inflated by surfaceGeometry.inflate;
    // handing the compositor `css` instead makes the two ways of being wrong
    // symmetric, and one of them paints strip text onto the bare desktop.
    expect(runSrc).toMatch(/spec\.glass/);
    expect(runSrc, 'the compositor must never be handed the un-inflated boxes').not.toMatch(/spec\.css/);
    expect(payloadSrc, 'the renderer must never be handed the inflated boxes').not.toMatch(/spec\.glass/);
    expect(stageSrc, 'the start shape is a glass frame too').toMatch(/spec\.glass\[0\]/);
  });

  it('brackets the content fade to the part of the curve that can contain it', () => {
    // Requirement four. During the neck the box is 44% of the pill's width;
    // anything visible there is sliced to nothing.
    expect(payloadSrc).toMatch(/reveal: spec\.reveal/);
    expect(specSrc).toMatch(/content:/);
    // Computed per morph — it moves with the rung and the saved strip size.
    expect(specSrc).not.toMatch(/0\.78|0\.8\b/);
  });

  it('hands a morph that TRAVELS back to the window tween', () => {
    // A strip dragged into a corner needs a stage covering the union of both
    // ends — most of the screen. That is both expensive and the wrong picture:
    // Mercury describes a grow, not a translation.
    expect(squeeze(specSrc)).toContain('stage.width*stage.height>endArea*MERCURY_STAGE_MAX');
    expect(WM_SRC).toMatch(/const MERCURY_STAGE_MAX = \d/);
  });

  it('an interrupt reuses the stage, drops key frame 0, and cannot be landed on', () => {
    // Requirement five. Playing a collapse backwards is what makes the stage
    // identical in both directions — so a re-expand mid-collapse issues no
    // setBounds at all, which is the cleanest possible interrupt.
    expect(squeeze(forSrc)).toContain('stage:prev.stage');
    expect(squeeze(forSrc)).toContain('resume:true');
    expect(squeeze(stageSrc)).toContain('if(spec.resume)return;');
    // With no key frame at 0 a composition animation continues from the
    // property's CURRENT value instead of snapping back to a start it has left.
    // …on an engine that permits it. Core Animation does not, and its frame 0
    // already IS the live shape (_resumeSpec builds `start` from mercuryAt), so
    // keeping it there costs at most a rounding seam.
    expect(squeeze(runSrc)).toMatch(/_dropZero\?spec\.glass\.slice\(1\)/);
    // A generation counter, not a cancel flag: the superseded settle must not
    // land its resting shape on top of the live morph.
    expect(runSrc).toMatch(/_supersedeMercury\(\)/);
    expect(squeeze(runSrc)).toContain('if(seq!==state._morphSeq)return');
    const sup = code(fnBody(WM_SRC, '_supersedeMercury'));
    expect(sup).toMatch(/state\._morphSeq/);
    expect(sup).toMatch(/clearTimeout\(state\._morphTimer\)/);
    // The two engines are mutually exclusive, so starting either stops the
    // other: a stale Mercury settle would re-apply the previous morph's
    // resting shape on top of a live tween, and a tween still stepping
    // setBounds would trample the stage frame by frame.
    expect(sup).toMatch(/clearTimeout\(state\._surfTween\)/);
    // …and BOTH morphs retire the previous one, including when they themselves
    // fall back to the tween.
    // …and the ONE driver both morphs run through retires the previous one,
    // including when it itself falls back to the tween.
    expect(driverSrc, 'the driver must supersede the morph it replaces').toMatch(/_supersedeMercury\(\);/);
    expect(driverSrc.indexOf('_mercuryFor('), 'the old spec must be read before it is retired')
      .toBeLessThan(driverSrc.indexOf('_supersedeMercury();'));
    // …and the resize handler still reconciles a stranded clip, exactly as
    // _applyCollapsedGlass always did (pinned in its own describe above).
    expect(squeeze(WM_SRC)).toContain("win.on('resize'");
  });

  it('does not neck twice', () => {
    // Re-expanding at t=0.4 of a collapse must not pinch back down to 44%
    // (the neck) and then 70% (the climb) of its own width before opening —
    // that reads as a stutter, not as a change of mind.
    expect(forSrc).toMatch(/skipApproach:/);
    expect(squeeze(forSrc)).toMatch(/live\.h>restH\*1\.5/);
  });

  it('the expand settle re-shapes the glass BEFORE the window shrinks to the panel', () => {
    // The expanded shape is `{x:0,y:0,radius}` with w/h OMITTED, which the
    // native side resolves against the LIVE client rect — so it is correct for
    // the stage before the resize AND for the panel after it. Bounds first
    // would offset the clip by (to − stage) inside the new window.
    const settle = expandSrc.slice(expandSrc.indexOf('settle: (mercury)'));
    expect(settle).toMatch(/if \(mercury\)/);
    const shape = settle.indexOf('backdrop.setShape');
    const bounds = settle.indexOf('win.setBounds(to)');
    expect(shape).toBeGreaterThan(-1);
    expect(bounds).toBeGreaterThan(shape);
  });

  it('the collapse settle is FORKED BY ENGINE, and Mercury lands the box first', () => {
    // The field bug. The collapse settle had no engine parameter at all — it
    // ran the pre-Mercury body verbatim, so a Mercury collapse applied a
    // PILL-relative capsule (`_fullPillRect`) to a window that was still the
    // STAGE. Under the old engine that clip fell outside the resting window and was
    // invisible; inside a stage it is a misplaced acrylic sliver hundreds of px
    // from the pill.
    const settle = collapseSrc.slice(collapseSrc.indexOf('settle: (mercury)'));
    expect(settle, 'the collapse settle must take the engine').toMatch(/if \(mercury\)/);

    // MERCURY: chrome → bounds → glass. The stale stage-relative clip then sits
    // below the new pill window's bottom edge and is simply not drawn.
    const merc = settle.slice(settle.indexOf('if (mercury)'), settle.indexOf('} else {'));
    expect(merc.indexOf('_restoreCollapsedChrome(win)')).toBeGreaterThan(-1);
    expect(merc.indexOf('_restoreCollapsedChrome(win)')).toBeLessThan(merc.indexOf('win.setBounds(want)'));
    expect(merc.indexOf('win.setBounds(want)')).toBeLessThan(merc.indexOf('_setCollapsedGlass(win, want)'));

    // FALLBACK: glass → chrome → bounds, exactly as it always was.
    const fall = settle.slice(settle.indexOf('} else {'), settle.indexOf('win.setOpacity'));
    expect(fall.indexOf('_setCollapsedGlass(win, want)')).toBeGreaterThan(-1);
    expect(fall.indexOf('_setCollapsedGlass(win, want)')).toBeLessThan(fall.indexOf('_restoreCollapsedChrome(win)'));
    expect(fall.indexOf('_restoreCollapsedChrome(win)')).toBeLessThan(fall.indexOf('win.setBounds(want)'));
  });

  it('BOTH directions settle through Mercury\'s own settle and say so', () => {
    // The field log read `collapse settled (surface morph)` on a run that was
    // demonstrably Mercury, because that string was hardcoded while expand's
    // twin was engine-aware. One template, one dispatch, both directions.
    expect(driverSrc).toMatch(/console\.log\(`\[winmgr\] \$\{mode\} settled \(\$\{engine\}\)`\)/);
    expect(driverSrc).toMatch(/_runMercury\(win, mercury, \(\) => _settled\('mercury'\)\)/);
    // The fallback settles through the SAME engine-named settle — now the instant
    // snap, since the window tween is deleted.
    expect(driverSrc).toMatch(/_settled\('instant'\)/);
    // No direction may carry a hardcoded engine name in a settle log. (Against
    // comment-stripped source: the prose above _runSurfaceMorph names the old
    // string as the regression it fixed.)
    expect(code(WM_SRC), 'the old hardcoded settle log must be gone')
      .not.toMatch(/settled \(surface morph\)/);
    // …and the start log is the same single template.
    expect(driverSrc).toMatch(/\[winmgr\] \$\{mode\} start \(\$\{mercury \? 'mercury' : 'instant \(no native glass\)'\}\)/);
  });

  it('NO WINDOW RESIZE IS EVER VISIBLE MID-MORPH — the flag outlives the landing', () => {
    // `[strip-resize] 300 × 130` in the field log was the settle's own restore:
    // the collapse settle cleared state.stripMorphing on its FIRST line, which
    // un-gated the old window tween's resize backstop (the logger AND
    // _applyCollapsedGlass) for the chrome+bounds restore that came after it.
    // Expand had already learned to clear the flag on a delay AFTER its
    // setBounds; the shared driver now does it for both.
    const settleFn = driverSrc.slice(driverSrc.indexOf('const _settled'));
    expect(settleFn.indexOf('h.settle(merc)')).toBeGreaterThan(-1);
    expect(settleFn.indexOf('h.settle(merc)'), 'the flag must be cleared AFTER the settle body')
      .toBeLessThan(settleFn.indexOf('state.stripMorphing = false; }, MORPH_SETTLE_HOLD_MS'));
    expect(settleFn).toMatch(/setTimeout\(\(\) => \{ state\.stripMorphing = false; \}, MORPH_SETTLE_HOLD_MS\)/);
    expect(WM_SRC).toMatch(/const MORPH_SETTLE_HOLD_MS = \d+/);
    // The one early-out (window gone / view mode flipped) is the only place the
    // flag may be dropped without the delay.
    expect((settleFn.match(/state\.stripMorphing = false/g) || []).length).toBe(2);
    // The resize backstop that this protects is still guarded by that flag.
    const resize = WM_SRC.slice(WM_SRC.indexOf("win.on('resize'"));
    expect(squeeze(resize.slice(0, 200))).toContain('if(state.stripMorphing)return;');
    // …and nothing else may resize the window while a morph runs: the two
    // collapsed-pill sizers both bail on the flag (resetPillWidth was the one
    // that did not, and it is reachable for the whole collapse because
    // pillViewMode is already 'collapsed'). Bailing DEFERS rather than drops —
    // a refused shrink had no retry anywhere, so one morph collision left the
    // busy window (and capsule) wide for the rest of the turn.
    expect(squeeze(code(fnBody(WM_SRC, 'setPillBusyWidth'))), 'setPillBusyWidth must not fight a morph')
      .toContain('if(state.stripMorphing)return_deferBusyWidth(width);');
    expect(squeeze(code(fnBody(WM_SRC, 'resetPillWidth'))), 'resetPillWidth must not fight a morph')
      .toContain('if(state.stripMorphing)return_deferBusyWidth(0);');
    // The deferral itself may only re-enter the guarded sizers — never touch
    // the window directly, or it IS the mid-morph resize the guard forbids.
    const defer = code(fnBody(WM_SRC, '_deferBusyWidth'));
    expect(defer).not.toMatch(/setBounds|setMinimumSize|setMaximumSize/);
    expect(squeeze(defer)).toContain('setPillBusyWidth(w);elseresetPillWidth();');
    // …and it re-checks the flag before replaying, or the replay lands mid-morph.
    expect(squeeze(defer)).toContain('if(state.stripMorphing){');
  });

  it("the close's tidy-up lands AFTER the collapse, not at t=0, and never empties the thread", () => {
    // 'strip-closed' clears the file badge — the `[file] Cleared` line that
    // landed between `collapse start` and the settle in the field log. When
    // this was 'strip-reset', which also deleted the conversation, sending it
    // up front made the bracketed WAAPI content fade ramp 1 → 0 over an
    // ALREADY EMPTY panel. The thread itself now survives every close
    // (lib/stripChat.js, strip-keeps-chat.test.js).
    const send = collapseSrc.indexOf("send('strip-closed')");
    expect(send, 'the tidy-up must still be sent').toBeGreaterThan(-1);
    expect(send, 'the tidy-up must live in the post-settle hook')
      .toBeGreaterThan(collapseSrc.indexOf('afterSettle:'));
    // …and never before the morph starts.
    expect(collapseSrc.slice(0, collapseSrc.indexOf('_runSurfaceMorph(')))
      .not.toMatch(/strip-closed|strip-reset/);
    expect(collapseSrc).not.toMatch(/strip-reset/);
  });

  it('both directions describe the pill end with the SAME endpoint helper', () => {
    // Expand was fixed to start from the shape actually on screen
    // (_surfaceRect); collapse kept targeting the resting bar
    // unconditionally, so the two directions did not agree on what the pill is.
    expect(squeeze(expandSrc)).toContain('constfrom=_surfaceRect()');
    expect(squeeze(collapseSrc)).toContain('_pillTo=_surfaceRect()');
    expect(collapseSrc, 'collapse must not re-introduce the unconditional bar')
      .not.toMatch(/_barRect\(\)/);
  });

  it('the size-constraint relax is shared, so a wide stage is never clamped', () => {
    // Windows clamps setBounds to the window's own min/max. Expand relaxed them
    // before sizing the box; collapse never did, so a Mercury stage wider than
    // _restoreExpandedChrome's 635 ceiling was silently clamped — and every clip
    // coordinate inside it was then wrong.
    expect(squeeze(driverSrc)).toContain('win.setMinimumSize(1,1);win.setMaximumSize(0,0);');
    const relax = driverSrc.indexOf('win.setMinimumSize(1, 1)');
    expect(relax).toBeLessThan(driverSrc.indexOf('_startMercuryStage(win, mercury)'));
    expect(relax).toBeLessThan(driverSrc.indexOf('win.setBounds(from)'));
    expect(relax).toBeGreaterThan(driverSrc.indexOf('h.beforeBox(mercury)'));
    for (const [label, src] of [['expandStrip', expandSrc], ['collapseStrip', collapseSrc]]) {
      expect(src, `${label} must not keep a private relax`).not.toMatch(/setMaximumSize\(0, 0\)/);
    }
  });
});

describe('the renderer only goes translucent when the glass is really there', () => {
  const src = code(WM_SRC);

  it('the glass flag is raised INSIDE the native-only path', () => {
    const glassFn = code(fnBody(WM_SRC, '_setCollapsedGlass'));
    expect(glassFn).toMatch(/state\.stripGlass = true/);
    expect(glassFn).toMatch(/_sendWhenLoaded\(win, 'strip-glass', true\)/);
    // …and that path is unreachable unless the compositor owns the window.
    expect(glassFn.indexOf('isNativeShape')).toBeLessThan(glassFn.indexOf('state.stripGlass = true'));
  });

  it('every fallback clears it — an opaque pill is the safe failure', () => {
    // A pill left translucent with no glass behind it is invisible on a light
    // desktop, and it is the app's only idle affordance.
    expect(code(fnBody(WM_SRC, '_clearGlassFlag'))).toMatch(/state\.stripGlass = false/);
    // The collapse settle: whatever _setCollapsedGlass could not do, undo —
    // on BOTH engine branches of the fork.
    expect((squeeze(src).match(/if\(!_setCollapsedGlass\(win,want\)\)_clearGlassFlag\(win\)/g) || []).length).toBe(2);
    // The WCA branch (Win10 / addon absent / QM_BACKDROP=0 / kill switch mid
    // session) clears its accent while collapsed — so there is no glass, and
    // the flag must say so.
    const wca = code(WM_SRC.slice(WM_SRC.indexOf('\n    _applyWcaForViewMode = () => {')));
    const collapsedBranch = wca.slice(wca.indexOf('_clearWcaAccentPolicy(win);'), wca.indexOf('};'));
    expect(collapsedBranch).toMatch(/_clearGlassFlag\(win\)/);
  });

  it('the CSS is gated on that flag, for every collapsed rung', () => {
    const css = readFileSync(path.join(DESKTOP, 'css', 'surface-morph.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    // Every translucent collapsed rule keys on body.qm-glass — the same signal
    // the strip's pre-glass fill uses from the other side.
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .map((m) => ({ sel: m[1].trim().replace(/\s+/g, ' '), body: m[2] }));
    const glassRules = rules.filter((r) => /qm-glass(?!\))/.test(r.sel) && /background|border|opacity/.test(r.body));
    expect(glassRules.length, 'no collapsed-on-glass rules found').toBeGreaterThanOrEqual(4);
    // A rule that paints NOTHING is safe in every phase, including mid-morph —
    // it is the absence of paint that the :not(.qm-morphing) guard exists to
    // guarantee. The authoritative "the glass is the only surface" rule at the
    // end of surface-morph.css is exactly that, so it is exempt.
    // Read the VALUE, do not pattern-match around it. `/prop\s*:\s*(?!x)/` looks
    // right and is always true: \s* backtracks to zero, so the lookahead lands on
    // the space after the colon instead of on the value, and a space is never `x`.
    const valueOf = (body, prop) => {
      const m = new RegExp(`(?:^|;|\\n)\\s*${prop}\\s*:([^;]*)`).exec(body);
      return m ? m[1].replace(/!important/g, '').trim() : null;
    };
    // `var(--qm-glass-shade, transparent)` is the user's glass-tint slider and
    // is the ONE sanctioned fill in front of the material (see the block comment
    // on that rule). Unset — which is every platform that never sends it — it
    // resolves to `transparent`, so it belongs in this list on its own terms.
    // Its own gate is asserted separately below, since it must reach the
    // expanded panel and therefore cannot carry :not(.qm-expanded).
    const SHADE = /^var\(--qm-glass-shade,\s*transparent\)$/;
    const paints = (v) => !!v && !/^(transparent|none|0|initial|unset)$/.test(v) && !SHADE.test(v);
    const paintsSomething = (body) =>
      paints(valueOf(body, 'background')) || paints(valueOf(body, 'background-color'))
      || paints(valueOf(body, 'border')) || paints(valueOf(body, 'border-color'))
      || paints(valueOf(body, 'box-shadow'));
    for (const r of glassRules.filter((x) => paintsSomething(x.body))) {
      expect(r.sel, `${r.sel} must not apply to the expanded panel`).toMatch(/:not\(\.qm-expanded\)/);
      expect(r.sel, `${r.sel} must not paint during the window morph`).toMatch(/:not\(\.qm-morphing\)/);
    }
    // …and the ladder's every collapsed rung is covered.
    expect(css).toMatch(/qm-glass[^{]*\.surface\.is-bar\s*\{/);
    expect(css).toMatch(/qm-glass[^{]*\.surface\.is-busy/);
    expect(css).toMatch(/qm-glass[^{]*:not\(\.state-listening\)/);

    // The shade's own gate. It is exempt from :not(.qm-expanded) BY DESIGN —
    // it has to reach the panel, which is the surface the slider exists to
    // move — but :not(.qm-morphing) is not negotiable for it either: while the
    // window is the animating box the surface fills it, so a fill here would
    // paint the whole shrinking window.
    const shadeRules = rules.filter((r) => SHADE.test(String(valueOf(r.body, 'background'))));
    expect(shadeRules.length, 'the shade rule went missing').toBe(1);
    expect(shadeRules[0].sel).toMatch(/:not\(\.qm-morphing\)/);
    expect(shadeRules[0].sel, 'must land on the node the pill and panel SHARE')
      .toMatch(/\.pill\.surface$/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 3. QM_BACKDROP=0 — the one-flag revert
// ════════════════════════════════════════════════════════════════════════════

describe('QM_BACKDROP=0 forces the old WCA path', () => {
  let saved;
  beforeEach(() => { saved = process.env.QM_BACKDROP; });
  afterEach(() => {
    if (saved === undefined) delete process.env.QM_BACKDROP;
    else process.env.QM_BACKDROP = saved;
    delete require.cache[require.resolve(BACKDROP_JS)];
  });

  function freshBackdrop() {
    delete require.cache[require.resolve(BACKDROP_JS)];
    return require(BACKDROP_JS);
  }

  it('lives in lib/backdrop.js — one place, not scattered through the callers', () => {
    expect(BD_SRC).toMatch(/process\.env\.QM_BACKDROP === '0'/);
    expect(code(WM_SRC)).not.toMatch(/QM_BACKDROP/);
    expect(code(MAIN_SRC)).not.toMatch(/QM_BACKDROP/);
  });

  it('is consulted by BOTH the engine verdict and every pass-through', () => {
    expect(code(fnBody(BD_SRC, '_engineAvailable'))).toMatch(/_optOut/);
    expect(code(fnBody(BD_SRC, '_unavailable'))).toMatch(/_optOut/);
  });

  it('reports itself in diagnostics, on and off', () => {
    delete process.env.QM_BACKDROP;
    expect(freshBackdrop().diagnostics().optOut).toBe(false);
    process.env.QM_BACKDROP = '0';
    const bd = freshBackdrop();
    expect(bd.diagnostics().optOut).toBe(true);
    expect(bd.diagnostics().engineAvailable).toBe(false);
  });

  it('keeps isNativeShape false and every call a no-op', () => {
    process.env.QM_BACKDROP = '0';
    const bd = freshBackdrop();
    const win = { id: 11, isDestroyed: () => false, once() {}, getNativeWindowHandle: () => Buffer.alloc(8) };
    expect(bd.attach(win, {}).ok).toBe(false);
    expect(bd.isNativeShape(win)).toBe(false);
  });

  it('is NOT the shared kill switch — setDisabled(false) cannot clear it', () => {
    // main.js calls setDisabled(store.get('disableNativeGlass', false)) on every
    // boot. Routing the flag through `_disabled` would mean the first store read
    // wipes it, i.e. the revert would work only until main.js is wired.
    process.env.QM_BACKDROP = '0';
    const bd = freshBackdrop();
    bd.setDisabled(false);
    expect(bd.diagnostics().optOut).toBe(true);
    expect(bd.diagnostics().engineAvailable).toBe(false);
  });

  it('does not disable the OTHER glass engine — that is the whole point', () => {
    // QM_BACKDROP=0 means "old WCA path", not "no glass". Only
    // QM_NO_NATIVE_GLASS / the tray toggle turn windowManager's path off.
    process.env.QM_BACKDROP = '0';
    const bd = freshBackdrop();
    expect(bd.isDisabled()).toBe(false);
    expect(WM_SRC).toMatch(/let _glassDisabled = process\.env\.QM_NO_NATIVE_GLASS === '1'/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 4. main.js wiring
// ════════════════════════════════════════════════════════════════════════════

describe('main.js wires the shim', () => {
  it('forwards the kill switch from the same place as windowManager.setGlassDisabled', () => {
    expect(MAIN_SRC).toMatch(/backdrop\.setDisabled\(store\.get\('disableNativeGlass', false\)\)/);
    const a = MAIN_SRC.indexOf("windowManager.setGlassDisabled(store.get('disableNativeGlass'");
    const b = MAIN_SRC.indexOf("backdrop.setDisabled(store.get('disableNativeGlass'");
    expect(a).toBeGreaterThan(-1);
    expect(b - a).toBeGreaterThan(0);
    expect(b - a).toBeLessThan(600);   // same block, not some other lifecycle hook
  });

  it('feeds the crash breaker the boot outcome', () => {
    expect(MAIN_SRC).toMatch(/const outcome = checkAndArmSessionStamp\(\)/);
    expect(MAIN_SRC).toMatch(/backdrop\.noteLaunchOutcome\(outcome\)/);
  });

  it('logs the capability report once at startup', () => {
    expect((MAIN_SRC.match(/backdrop\.diagnostics\(\)/g) || []).length).toBe(1);
  });

  it('the tray glass toggle also detaches the backdrop', () => {
    // The menu bar menu (lib/trayMenu.js) hands the toggle's new state to
    // windowManager's setGlass as `on`.
    const i = WM_SRC.indexOf('store.set("disableNativeGlass", !on)');
    expect(i).toBeGreaterThan(-1);
    expect(WM_SRC.slice(i, i + 600)).toMatch(/backdrop\.setDisabled\(!on\)/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 5. crashLog carries a dirty streak — the breaker's ammunition
// ════════════════════════════════════════════════════════════════════════════

describe('crashLog.checkAndArmSessionStamp tracks consecutive dirty shutdowns', () => {
  // crashLog resolves its stamp path through electron's app.getPath, and
  // electron is not installed in this (renderer-scoped) test environment. Rather
  // than assert on the source, stand a fake `electron` in front of Module._load
  // and drive REAL boot cycles against a real temp stamp file — the streak
  // arithmetic is the whole point of the change and deserves executing.
  let tmp, origLoad, crashLog;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'qm-crashlog-'));
    origLoad = Module._load;
    Module._load = function (request, ...rest) {
      if (request === 'electron') return { app: { isPackaged: true, getPath: () => tmp } };
      return origLoad.call(this, request, ...rest);
    };
    delete require.cache[require.resolve(CRASHLOG_JS)];
    crashLog = require(CRASHLOG_JS);
  });

  afterEach(() => {
    Module._load = origLoad;
    delete require.cache[require.resolve(CRASHLOG_JS)];
  });

  const stampPath = () => path.join(tmp, 'session-stamp.json');
  const stamp = () => JSON.parse(read(stampPath(), 'utf8'));

  it('a dev run keeps its own stamp, so it can never count against the installed app', () => {
    // On a Mac the dev data folder and the installed app's are one folder (the
    // disk ignores case). Dev sessions stopped from the editor never write
    // "clean", and used to trip the installed app's glass breaker.
    Module._load = function (request, ...rest) {
      if (request === 'electron') return { app: { isPackaged: false, getPath: () => tmp } };
      return origLoad.call(this, request, ...rest);
    };
    delete require.cache[require.resolve(CRASHLOG_JS)];
    const devLog = require(CRASHLOG_JS);
    devLog.checkAndArmSessionStamp();
    devLog.checkAndArmSessionStamp();          // two dirty dev sessions
    expect(() => read(stampPath(), 'utf8')).toThrow();   // the installed app's stamp is untouched
    expect(JSON.parse(read(path.join(tmp, 'session-stamp-dev.json'), 'utf8')).dirtyStreak).toBe(1);
  });

  it('first run: nothing known, streak 0', () => {
    const r = crashLog.checkAndArmSessionStamp();
    expect(r.prevClean).toBeNull();
    expect(r.dirtyStreak).toBe(0);
  });

  it('counts dirty sessions upward across launches, and the count survives in the file', () => {
    crashLog.checkAndArmSessionStamp();            // launch 1 — arms dirty
    expect(stamp().clean).toBe(false);

    const l2 = crashLog.checkAndArmSessionStamp(); // launch 2 — l1 never marked clean
    expect(l2.prevClean).toBe(false);
    expect(l2.dirtyStreak).toBe(1);
    expect(stamp().dirtyStreak).toBe(1);           // carried through the file

    const l3 = crashLog.checkAndArmSessionStamp(); // launch 3 — two in a row
    expect(l3.dirtyStreak).toBe(2);

    // …which is exactly what trips the backdrop's breaker — in a PACKAGED
    // build. It deliberately does not arm in dev, where Ctrl+C and a supervisor
    // restart are indistinguishable from a crash, so `packaged` is injected.
    delete require.cache[require.resolve(BACKDROP_JS)];
    const bd = require(BACKDROP_JS);
    expect(bd.noteLaunchOutcome(l3, { packaged: false }).tripped).toBe(false);
    const verdict = bd.noteLaunchOutcome(l3, { packaged: true });
    expect(verdict).toEqual({ streak: 2, tripped: true, known: true });
    expect(bd.forcedReason()).toMatch(/2 consecutive/);
    delete require.cache[require.resolve(BACKDROP_JS)];
  });

  it('a clean shutdown resets the streak to zero', () => {
    crashLog.checkAndArmSessionStamp();
    crashLog.checkAndArmSessionStamp();
    expect(crashLog.checkAndArmSessionStamp().dirtyStreak).toBe(2);
    crashLog.markCleanShutdown();
    const next = crashLog.checkAndArmSessionStamp();
    expect(next.prevClean).toBe(true);
    expect(next.dirtyStreak).toBe(0);
  });

  it('an unreadable stamp is UNKNOWN, never dirty — a breaker must not arm on noise', () => {
    writeFileSync(stampPath(), 'not json at all');
    const r = crashLog.checkAndArmSessionStamp();
    expect(r.prevClean).toBeNull();
    expect(r.dirtyStreak).toBe(0);
  });

  it('preserves the existing return shape for the callers that predate the streak', () => {
    crashLog.checkAndArmSessionStamp();
    const r = crashLog.checkAndArmSessionStamp();
    expect(r).toHaveProperty('prevClean');
    expect(r).toHaveProperty('prevStartedAt');
    expect(typeof r.prevStartedAt).toBe('string');
  });
});

// ── the native animation must degrade, never abort ───────────────────────────
//
// The bug this pins cost more debugging rounds than any other in the morph
// work. `CreateCubicBezierEasingFunction` validates its control points more
// strictly than CSS does, and BOTH Mercury curves are outside what it accepts:
// the expand curve overshoots (y1 = 1.3) and the collapse curve is that one
// time-reversed, which puts y2 at -0.3. Creating the easing threw, the throw
// escaped the per-frame loop, and the single catch around the whole block
// discarded all five key frames and reported one word: "compositor rejected the
// animation".
//
// On screen that is identical to the native path never having been chosen — so
// round after round of fixes "changed nothing", because nothing was running.
//
// The curve is a preference. The key frames ARE the animation. Losing the first
// must never cost the second.
describe('backdrop.cpp survives an easing the compositor will not accept', () => {
  const CPP = readFileSync(
    path.join(DESKTOP, 'native', 'qm-backdrop', 'src', 'backdrop.cpp'), 'utf8');
  const CPP_CODE = CPP.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('creates each frame curve through MakeEase, not a bare Create call', () => {
    // A bare CreateCubicBezierEasingFunction inside the build loop is the whole
    // bug: it is the call that throws, and it throws where nothing catches it.
    const loop = CPP_CODE.slice(CPP_CODE.indexOf('std::vector<wuc::CompositionEasingFunction> eases'),
                                CPP_CODE.indexOf('const auto dur'));
    expect(loop).toMatch(/MakeEase\(kfs\[f\]\.ease/);
    expect(loop).not.toMatch(/CreateCubicBezierEasingFunction/);
  });

  it('MakeEase falls back exact → clamped → linear, and every step is guarded', () => {
    const fn = CPP_CODE.slice(CPP_CODE.indexOf('wuc::CompositionEasingFunction MakeEase'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    // Three attempts...
    expect((body.match(/CreateCubicBezierEasingFunction/g) || []).length).toBe(2);
    expect(body).toMatch(/CreateLinearEasingFunction/);
    // ...and the first two are the ones allowed to fail.
    expect((body.match(/catch \(\.\.\.\) \{\}/g) || []).length).toBe(2);
    // The clamp is to the unit box — that is the range the compositor accepts,
    // and it is what turns 1.3 and -0.3 into something legal.
    expect(body).toMatch(/v < 0\.0f \? 0\.0f : \(v > 1\.0f \? 1\.0f : v\)/);
  });

  it('reports the degradation instead of flattening Mercury silently', () => {
    expect(CPP_CODE).toMatch(/SetB\(out, "easingClamped", true\)/);
    expect(CPP_CODE).toMatch(/SetB\(out, "easingLinearised", true\)/);
    // ...and the caller prints it, so a flattened curve shows up in the field
    // log rather than only as "it feels a bit off".
    expect(WM_SRC).toMatch(/easingClamped/);
    expect(WM_SRC).toMatch(/easingLinearised/);
  });

  it('a rejection names WHICH of the four native steps refused', () => {
    // One reason string for five distinct causes is what made the first
    // rejection unreadable. `step` advances through the block; the catch
    // reports where it stopped.
    for (const s of ['"clip"', '"easing"', '"build"', '"commit"']) {
      expect(CPP_CODE, `step ${s} is never marked`).toMatch(
        new RegExp(`step = ${s}`));
    }
    const catches = CPP_CODE.slice(CPP_CODE.indexOf('step = "commit"'));
    expect(catches).toMatch(/Fail\(out, step,/);
    // hr is the other half: it separates "malformed frame list" from "the
    // compositor refused a legal-looking call".
    expect(catches).toMatch(/SetS\(out, "hr", HrToString/);
    expect(WM_SRC).toMatch(/step: r && r\.failedStep/);
    expect(WM_SRC).toMatch(/hr: r && r\.hr/);
  });
});

// ── the commit is eight independent calls, not one ───────────────────────────
//
// The first fix made the easing survivable and the failure name its step, and
// the step it named was `commit`: E_INVALIDARG out of StartAnimation itself.
// Same shape of bug one layer down — eight calls inside one try, so whichever
// property the compositor will not animate took the other seven with it.
//
// A clip property that refuses to ANIMATE still SETS fine. So a refusal is
// worth exactly one property's motion, and the rest of the morph should run.
describe('backdrop.cpp commits each clip property independently', () => {
  const CPP = readFileSync(
    path.join(DESKTOP, 'native', 'qm-backdrop', 'src', 'backdrop.cpp'), 'utf8');
  const CPP_CODE = CPP.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const COMMIT = CPP_CODE.slice(CPP_CODE.indexOf('step = "commit"'),
                                CPP_CODE.indexOf('catch (const winrt::hresult_error& e)',
                                                 CPP_CODE.indexOf('step = "commit"')));

  it('never calls StartAnimation unguarded', () => {
    // A bare StartAnimation in the commit block is the bug: it throws out to the
    // block-level catch, which discards the other seven.
    expect(COMMIT).not.toMatch(/\bclip\.StartAnimation\(/);
    expect(COMMIT).toMatch(/TryStart\(b->clip, kEdgeProps\[i\]/);
    expect(COMMIT).toMatch(/TryStart\(b->clip, kRadiusProps\[i\]/);
  });

  it('lands the destination on any property it could not animate', () => {
    // Otherwise that property sits at its OLD value under seven animating
    // neighbours — a clip that is part-morphed forever, which is worse than
    // either extreme.
    for (const setter of ['Left(v)', 'Top(v)', 'Right(v)', 'Bottom(v)',
                          'TopLeftRadius(v)', 'TopRightRadius(v)',
                          'BottomLeftRadius(v)', 'BottomRightRadius(v)']) {
      expect(COMMIT, `refused ${setter} is never landed`).toContain(`b->clip.${setter}`);
    }
  });

  it('names which properties refused, and counts the ones that ran', () => {
    expect(COMMIT).toMatch(/Name\(refused, kEdgeProps\[i\]\)/);
    expect(COMMIT).toMatch(/Name\(refused, kRadiusProps\[i\]\)/);
    expect(COMMIT).toMatch(/SetS\(out, "refusedProps", refused\)/);
    expect(COMMIT).toMatch(/SetN\(out, "animatedProps", started\)/);
    expect(WM_SRC).toMatch(/refused: r && r\.refusedProps/);
  });

  it('a total refusal is a failure, not a partial success', () => {
    // `ok` has to keep meaning "something moved". Eight refusals with no
    // exception escaping would otherwise report success while the glass stood
    // perfectly still — the exact ambiguity this whole investigation was lost to.
    const total = COMMIT.slice(COMMIT.indexOf('if (started == 0)'));
    expect(total).toMatch(/Fail\(out, "commit"/);
    expect(total).toMatch(/settledToLastFrame/);
  });
});

// ── the corner radii do not need to animate ──────────────────────────────────
//
// Empirically, on every build tested, the four properties that refuse
// StartAnimation are exactly the corner radii: CompositionRectangleClip
// animates its EDGES and not its corners.
//
// That turned out not to matter. RectangleClip clamps a radius to
// min(w, h) / 2 at RENDER time, against the box the edge animations are
// already moving — and that clamp is the SAME expression the authored radius
// curve is built from. So one constant reproduces the curve for free, and the
// only thing that must be right is WHICH constant.
describe('a refused corner radius falls back to the roundest endpoint', () => {
  const CPP = readFileSync(
    path.join(DESKTOP, 'native', 'qm-backdrop', 'src', 'backdrop.cpp'), 'utf8');
  const CPP_CODE = CPP.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const geo = require(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'));

  it('radiusFor IS the render clamp — that equivalence is the whole trick', () => {
    // If these two ever diverge, the constant stops reproducing the curve and
    // the fallback silently becomes wrong instead of free.
    for (const [want, w, h] of [[24, 48, 9], [24, 21, 22], [24, 34, 643],
                                [24, 413, 748], [4.5, 48, 9], [32, 430, 763]]) {
      expect(geo.radiusFor(want, w, h)).toBeCloseTo(Math.min(want, Math.min(w, h) / 2), 6);
    }
  });

  it('a constant 24 reproduces the authored Mercury radius at every key frame', () => {
    const pill = { x: 191, y: 754, w: 48, h: 9 };
    const panel = { x: 9, y: 15, w: 413, h: 748 };
    for (const mode of ['expand', 'collapse']) {
      const [a, b] = mode === 'expand' ? [pill, panel] : [panel, pill];
      // `glass` is the list handed to the native animateShape — the one whose
      // radii the compositor refuses. Assert against exactly that list.
      const { glass } = geo.mercuryKeyframes(a, b, {
        mode, fromRadius: mode === 'expand' ? 4.5 : 24, toRadius: mode === 'expand' ? 24 : 4.5,
        stage: { x: 0, y: 0, w: 430, h: 762 }, character: 'mercury',
      });
      // Mercury is three key frames now — pill, land on the panel at 0.80, hold
      // — one moving segment, so a mid frame cannot restart the easing.
      expect(glass.length, `${mode} produced no glass frames`).toBe(3);
      for (const k of glass) {
        const rendered = Math.min(24, Math.min(k.w, k.h) / 2);
        // Every frame whose authored radius is a stadium is reproduced EXACTLY
        // (the pill end — its stadium is well under the 24 constant). The rest
        // are the panel frames, where the constant IS the radius. With no neck
        // and no overshoot, no frame's authored radius exceeds the constant by
        // more than the 1px glass lead.
        const stadium = Math.min(k.w, k.h) / 2;
        if (k.radius >= stadium - 0.05) {
          expect(rendered, `${mode} @${k.at} stadium frame`).toBeCloseTo(Math.min(24, k.radius), 4);
        } else {
          expect(rendered, `${mode} @${k.at}`).toBeLessThanOrEqual(Math.max(k.radius, 24) + 0.01);
        }
      }
    }
  });

  it('the fallback constant is max(start, dest), never dest alone', () => {
    // dest alone is right for an expand (24) and badly wrong for a collapse
    // (4.5 — a square panel for the entire morph). The small end is
    // stadium-clamped either way, so the large end carries all the information.
    const commit = CPP_CODE.slice(CPP_CODE.indexOf('step = "commit"'));
    const radii = commit.slice(commit.indexOf('kRadiusProps[i], radAnim[i]'));
    expect(radii).toMatch(/\(std::max\)\(start\.tl, dest\.tl\)/);
    expect(radii).toMatch(/\(std::max\)\(start\.br, dest\.br\)/);
    // (std::max) parenthesised: windows.h defines a max() MACRO and an
    // unparenthesised std::max does not survive it.
    expect(radii).not.toMatch(/[^)]std::max\(/);
    expect(CPP_CODE).toMatch(/#include <algorithm>/);
  });

  it('still ATTEMPTS the radius animation, so a future OS just works', () => {
    const commit = CPP_CODE.slice(CPP_CODE.indexOf('step = "commit"'));
    expect(commit).toMatch(/TryStart\(b->clip, kRadiusProps\[i\], radAnim\[i\]\)/);
  });
});

// ── a rung report is one fact, not three ─────────────────────────────────────
//
// The field capture: at the end of a collapse the whole 300x130 pill window
// fills with a stadium-cornered slab of acrylic, then corrects itself a moment
// later.
//
// `reportSize()` in surface-state.js fires for EVERY rung, 'panel' included.
// 'panel' is not on the collapsed ladder, so _collapsedGlassShape correctly
// downgraded the NAME to 'bar' — and then used the panel's measurements anyway.
// shapeForRung clamps opts.w/h against the WINDOW and nothing else, so
// w=411,h=746 became a 294x132 capsule at radius 66 inside a 300x130 window.
// The next genuine rung report overwrote it, which is why it was intermittent.
describe('an off-ladder rung report cannot resize the collapsed capsule', () => {
  const geo = require(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'));
  const WINDOW = { x: 1570, y: 1262, width: 300, height: 130 };

  // The same three lines _collapsedGlassShape runs, kept in step with it by the
  // source assertion at the end of this block.
  const shapeFor = (r) => {
    const known = !!(r && r.rung && geo.RUNGS[r.rung]);
    const rung = known ? r.rung : 'bar';
    const capW = Math.max(0, Math.round(WINDOW.width) - 8);
    const capH = Math.max(0, Math.round(WINDOW.height) - 8);
    // Only the JS-sized rungs are genuinely measured — see _collapsedGlassShape.
    const measured = known && geo.isMeasuredRung(rung);
    // …and a measured rung's report still has to be plausible for a COLLAPSED
    // rung. Without this the measured rungs had no protection at all from the
    // panel-sized report the declared ones are guarded against — they simply
    // have no declared size to be checked against.
    const declaredH = (geo.RUNGS[rung] || {}).h || 46;
    const useH = measured && geo.measuresHeight(rung);
    // Too tall poisons the whole report (read while the surface was the PANEL);
    // too short poisons only the height (mid-ease up from the bar).
    const tooTall = measured && r.h > declaredH * 3;
    const plausibleH = !useH || (r.h >= declaredH / 2 && r.h <= declaredH * 3);
    // Nothing on the collapsed ladder is narrower than the resting bar, so a
    // narrower report is a box measured before it had a layout.
    const minW = (geo.RUNGS.bar || {}).w || 46;
    const wantW = (measured && !tooTall && r.w >= minW) ? Math.min(Math.round(r.w), capW) : undefined;
    const wantH = (useH && !tooTall && plausibleH && r.h > 0) ? Math.min(Math.round(r.h), capH) : undefined;
    return geo.toWindowSpace(geo.inflate(geo.shapeForRung(rung, WINDOW, { w: wantW, h: wantH }), 1), WINDOW);
  };

  it('a panel-sized report lands on the bar, not on the whole window', () => {
    const s = shapeFor({ rung: 'panel', w: 411, h: 746 });
    expect(s.w).toBeLessThanOrEqual(56);      // the 52x11 bar, +1 of glass lead
    expect(s.h).toBeLessThanOrEqual(14);
    // Identical to having heard nothing at all — which is the point: an
    // unrecognised report carries no information about the collapsed capsule.
    expect(s).toEqual(shapeFor(null));
  });

  it('no collapsed rung may fill the pill window', () => {
    for (const r of [{ rung: 'panel', w: 411, h: 746 }, { rung: 'panel', w: 9999, h: 9999 },
                     { rung: 'nonsense', w: 411, h: 746 }, null, undefined,
                     { rung: 'bar', w: 52, h: 11 }, { rung: 'pill', w: 132, h: 46 },
                     { rung: 'busy', w: 280, h: 46 }]) {
      const s = shapeFor(r);
      // The capsule is bottom-centred with an 8px pad; anything as tall as the
      // window is the blob, whatever its width.
      expect(s.h, `${JSON.stringify(r)} produced a full-height slab`).toBeLessThan(WINDOW.height - 8);
    }
  });

  it('a measured rung still gets its measurements', () => {
    // The whole reason the mirror exists: busy and notify are sized from their
    // own text. Rejecting off-ladder reports must not reject these.
    expect(shapeFor({ rung: 'busy', w: 280, h: 46 }).w).toBe(282);
    expect(shapeFor({ rung: 'notify', w: 300, h: 88 }).h).toBe(90);
  });

  it('notify is ON the ladder, so a toast keeps its glass', () => {
    // It is measured in BOTH axes by pillNotify, so it has no meaningful
    // declared size — but an unlisted rung has its measurements discarded with
    // its name, which would leave a sentence of text on a 52x11 sliver.
    expect(geo.RUNGS.notify).toBeTruthy();
    expect(geo.RUNG_RADIUS.notify).toBe(999);   // a stadium, per .pill.is-notify
    expect(shapeFor({ rung: 'notify', w: 300, h: 88 }).h)
      .toBeGreaterThan(shapeFor({ rung: 'bar', w: 52, h: 11 }).h);
  });

  it('windowManager rejects the name and the numbers together', () => {
    const fn = WM_SRC.slice(WM_SRC.indexOf('function _collapsedGlassShape('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toMatch(/const known = !!\(r && r\.rung && surfaceGeometry\.RUNGS\[r\.rung\]\)/);
    // Both measurements gated on the SAME `known`. Either one reading `r.w`/
    // `r.h` off a bare `r &&` is the bug back again.
    // A DECLARED rung's measurement can only agree with the ladder or be wrong,
    // so only the two genuinely-measured rungs may supply one.
    expect(body).toMatch(/const measured = known && surfaceGeometry\.isMeasuredRung\(rung\)/);
    // …and the set carries exactly the two label-measured rungs. `processing`
    // left it: by request it is a FIXED 150px rung now (the recording pill's
    // width), so it is declared, not measured — the immune-rung test below
    // covers it alongside dictation/command.
    expect(geo.MEASURED_RUNGS).toEqual(expect.arrayContaining(['busy', 'notify']));
    expect(geo.MEASURED_RUNGS).not.toContain('processing');
    // Every measured rung must still have a FALLBACK size on the ladder — a
    // report that arrives with no measurement has to land somewhere sane.
    for (const r of geo.MEASURED_RUNGS) expect(geo.RUNGS[r]).toBeTruthy();
    expect(body).toMatch(/wantW = \(measured && !tooTall && r\.w >= minW\)/);
    expect(body).toMatch(/wantH = \(useH && !tooTall && plausibleH && r\.h > 0\)/);
    // Only `notify` is measured in BOTH axes. busy/processing are 46 tall by
    // CSS and clear their inline height, so reportSize falls back to
    // offsetHeight — the box they are easing OUT of. Reading it threw away a
    // correct width over a stale height ("186x7": 186 right, 7 the bar's).
    expect(body).toMatch(/surfaceGeometry\.measuresHeight\(rung\)/);
    // The band, not just a ceiling: a 1x1 report (a box measured before layout)
    // is as wrong as a panel-sized one, and produced a 3px speck rather than a
    // slab — the same failure with the sign flipped.
    expect(body).toMatch(/r\.h >= declaredH \/ 2 && r\.h <= declaredH \* 3/);
    expect(body).not.toMatch(/\(r && r\.[wh] > 0\)/);
  });
});

// ── one contract, two implementations ────────────────────────────────────────
//
// macOS joined this subsystem by adding a SECOND NATIVE SOURCE behind the SAME
// N-API surface, not a second module with its own JS facade. That distinction is
// the whole design: index.js, lib/backdrop.js, windowManager's morph and the
// packaging entries exist exactly once and cannot drift between platforms.
//
// Four separate bugs in this subsystem came from two parallel copies of one thing
// drifting apart. A 755-line twin of the JS contract would have been that mistake
// at the largest scale available.
describe('the native glass engine is one contract with two implementations', () => {
  const NATIVE = path.join(DESKTOP, 'native', 'qm-backdrop');
  const GYP = readFileSync(path.join(NATIVE, 'binding.gyp'), 'utf8');
  const IDX = readFileSync(path.join(NATIVE, 'index.js'), 'utf8');
  const BUILD = readFileSync(path.join(NATIVE, 'scripts', 'build.js'), 'utf8');

  it('binding.gyp compiles ONE source per platform, from an empty default', () => {
    // Empty default is load-bearing: gyp APPENDS condition values, so a default
    // listed at the top would need `sources!` to remove in every other branch.
    expect(GYP).toMatch(/"sources":\s*\[\s*\]/);
    const win = GYP.slice(GYP.indexOf(`"OS=='win'"`), GYP.indexOf(`"OS=='mac'"`));
    const mac = GYP.slice(GYP.indexOf(`"OS=='mac'"`));
    expect(win).toContain('src/backdrop.cpp');
    expect(win).not.toContain('src/vibrancy.mm');
    expect(mac).toContain('src/vibrancy.mm');
    expect(mac).not.toContain('src/backdrop.cpp');
  });

  it('the mac branch links QuartzCore and turns ARC ON', () => {
    const mac = GYP.slice(GYP.indexOf(`"OS=='mac'"`));
    // CA* classes are NOT in AppKit; omitting this fails at LINK time, long
    // after the compile looked fine.
    expect(mac).toContain('-framework QuartzCore');
    // node-gyp does not set ARC. Without it the map's strong refs are unbalanced
    // +1s and the second attach crashes in objc_msgSend.
    expect(mac).toMatch(/"CLANG_ENABLE_OBJC_ARC":\s*"YES"/);
    expect(mac).toMatch(/"MACOSX_DEPLOYMENT_TARGET":\s*"11\.0"/);
    // The /std lesson transfers: do not pin the C++ standard.
    // Comments MENTION it (to say don't) — assert against code, not prose.
    expect(mac.replace(/#[^\n]*/g, '')).not.toContain('CLANG_CXX_LANGUAGE_STANDARD');
  });

  it('both natives export the same surface index.js REQUIREs', () => {
    const required = IDX.slice(IDX.indexOf('const REQUIRED ='), IDX.indexOf('let addon'));
    const names = [...required.matchAll(/'([a-zA-Z]+)'/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThanOrEqual(10);
    const mm = readFileSync(path.join(NATIVE, 'src', 'vibrancy.mm'), 'utf8');
    const cpp = readFileSync(path.join(NATIVE, 'src', 'backdrop.cpp'), 'utf8');
    for (const n of names) {
      expect(mm, `vibrancy.mm does not export ${n}`).toContain(`exports.Set("${n}"`);
      expect(cpp, `backdrop.cpp does not export ${n}`).toContain(`exports.Set("${n}"`);
    }
  });

  it('the binary is found by PLATFORM-keyed path, and built to the same one', () => {
    // One asarUnpack entry ("native/qm-backdrop/prebuilds/**") then covers both
    // installers, which is most of why this is one module and not two.
    expect(IDX).toMatch(/prebuilds.*\$\{process\.platform\}-\$\{arch\}/);
    expect(BUILD).toMatch(/'prebuilds', `\$\{process\.platform\}-\$\{arch\}`/);
    expect(BUILD).toMatch(/process\.platform !== 'win32' && process\.platform !== 'darwin'/);
  });

  it('the platform gate is a SWITCH, not a win32 test', () => {
    for (const src of [IDX, BD_SRC]) {
      expect(src).toMatch(/const SUPPORTED_PLATFORM = IS_WIN \|\| IS_MAC;/);
      // No bare `!IS_WIN` gate may survive — that is what excluded darwin.
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code).not.toMatch(/if \(!IS_WIN[\s)]/);
    }
  });
});

// ── the macOS scar tissue is GATED, once ─────────────────────────────────────
describe('Electron vibrancy and the native path are mutually exclusive', () => {
  it('_setStripVib refuses in ONE place, not at each of its seven call sites', () => {
    const fn = WM_SRC.slice(WM_SRC.indexOf('function _setStripVib('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    // The gate must be the FIRST thing, before the check-before-set shadow state
    // — otherwise _lastStripVib records a value that was never applied and the
    // next real call is skipped as a no-op.
    const stmts = body.split('\n').filter((l) => /^\s{2}\S/.test(l) && !/^\s*\/\//.test(l));
    expect(stmts[0]).toMatch(/backdrop\.isNativeShape\(win\)/);
    // Electron's setVibrancy installs its OWN unmasked full-rect effect view; two
    // live at once is the "two layers of glass" bug with the unmasked one winning.
    expect(body).toMatch(/return;/);
  });

  it('the guard machinery is gated but NOT yet deleted', () => {
    // Whether the private backdrop still detaches on a Space switch when the app
    // owns the effect view is UNMEASURED. Deleting the rebuild path first would
    // break the glass in a way that only appears after a Space switch — the
    // hardest kind of regression to attribute.
    expect(WM_SRC).toContain('_hardResetStripVibrancy');
    expect(WM_SRC).toContain('_vibDirty');
    expect(WM_SRC).toMatch(/DELIBERATELY NOT DELETED/);
  });
});

// ── the resume divergence is a CAPABILITY, not a platform branch ─────────────
describe('an interrupted morph resumes correctly on both engines', () => {
  it('the frame-0 drop is gated on the engine, never on process.platform', () => {
    const run = WM_SRC.slice(WM_SRC.indexOf('function _runMercury('));
    const head = run.slice(0, run.indexOf('backdrop.animateShape'));
    expect(head).toMatch(/backdrop\.capabilities\(\)\.requiresFrameAtZero/);
    expect(head).toMatch(/const _dropZero = spec\.resume && !/);
    // A platform test here would re-introduce exactly the branching the single
    // contract exists to remove.
    expect(head.replace(/\/\/[^\n]*/g, '')).not.toMatch(/process\.platform/);
  });

  it('capabilities() is exported and falsey-safe with no engine', () => {
    delete require.cache[require.resolve(BACKDROP_JS)];
    const bd = require(BACKDROP_JS);
    expect(typeof bd.capabilities).toBe('function');
    const caps = bd.capabilities();
    expect(caps).toBeTypeOf('object');
    // On a host with no engine every flag reads falsey, which is the SAFE
    // direction: `!requiresFrameAtZero` keeps the Windows behaviour, and Mercury
    // never runs without an engine anyway.
    expect(caps.requiresFrameAtZero).toBeFalsy();
    delete require.cache[require.resolve(BACKDROP_JS)];
  });
});

// ── the attach must not be inside a win32 gate ───────────────────────────────
//
// THE BUG THIS PINS. The whole backdrop block lived inside one
// `if (process.platform === "win32")` — correct while the backdrop was
// Windows-only, and the reason macOS silently never got it. The addon built,
// loaded, and reported engineAvailable:true with the right engine name; `attach`
// was simply never called, so isNativeShape stayed false, Mercury declined with
// "not on the composition engine", and the strip fell back to the old window
// tween.
//
// From the outside that is indistinguishable from the module failing to load —
// which is exactly the class of failure this subsystem keeps producing and the
// reason every diagnostic in it names its own cause.
describe('the composition backdrop is attached on every supported platform', () => {
  /** The chain of enclosing `{` lines above a given source line. */
  const enclosing = (src, needle) => {
    const lines = src.split('\n');
    const at = lines.findIndex((l) => l.includes(needle));
    expect(at, `not found: ${needle}`).toBeGreaterThan(-1);
    const out = [];
    let depth = 0;
    for (let i = at; i >= 0; i--) {
      depth += (lines[i].match(/\}/g) || []).length - (lines[i].match(/\{/g) || []).length;
      if (depth < 0) { out.push(lines[i].trim()); depth = 0; }
    }
    return out;
  };

  it('no platform gate encloses the attach call', () => {
    for (const g of enclosing(WM_SRC, 'const _native = _attachBackdrop();')) {
      expect(g, `attach is gated by: ${g}`).not.toMatch(/process\.platform|isMac|IS_WIN/);
    }
  });

  it('the WCA/DWM half IS still Windows-only', () => {
    // The split is the point: one engine per platform, and there is no accent
    // policy, no Mica and no DWM rounding to fight on macOS.
    // 4-space indent = the ASSIGNMENT inside the gate. The hoisted no-op default
    // is `  let _applyWcaForViewMode = () => {};` and must not match.
    const wca = enclosing(WM_SRC, '    _applyWcaForViewMode = () => {');
    expect(wca.some((g) => /IS_WIN_GLASS|process\.platform === "win32"/.test(g))).toBe(true);
    // …and the ready-to-show handler returns early off Windows, AFTER the attach.
    const rts = WM_SRC.slice(WM_SRC.indexOf('win.once("ready-to-show"'));
    const body = rts.slice(0, rts.indexOf('_wcaGuard'));
    expect(body.indexOf('_attachBackdrop()')).toBeLessThan(body.indexOf("startsWith('win')"));
  });

  it('_applyWcaForViewMode is reachable from the platform-neutral handler', () => {
    // It used to be a block-scoped const inside the win32 gate. Left there once
    // the handler moved out, it is a ReferenceError off win32 the moment the
    // window is ready — and `node --check` does NOT catch that, only runtime does.
    const decl = WM_SRC.indexOf('let _applyWcaForViewMode');
    expect(decl).toBeGreaterThan(-1);
    expect(WM_SRC).not.toMatch(/const _applyWcaForViewMode/);
    // Every use has to sit after the hoisted declaration.
    const uses = [...WM_SRC.matchAll(/_applyWcaForViewMode\(\)/g)].map((m) => m.index);
    expect(uses.length).toBeGreaterThanOrEqual(3);
    for (const u of uses) expect(u).toBeGreaterThan(decl);
  });

  it('detach is reachable off win32 too', () => {
    // An attach on both platforms with a Windows-only detach would leak a live
    // composition target on every macOS window close.
    for (const g of enclosing(WM_SRC, 'backdrop.detach(win)')) {
      expect(g).not.toMatch(/process\.platform === "win32"/);
    }
  });
});

// ── a measurement must be PLAUSIBLE for the rung it claims ───────────────────
//
// THE FIELD CASE, verbatim from the log:
//   rung "bar", reported [397,723], window [300,130]
//     -> shape [3,0,294,132] radius 66
// A 294x132 glass slab in a 300x130 window: the "second pill" wrapped around the
// real one.
//
// The earlier fix rejected an UNKNOWN rung's measurements. That did not cover
// this, because 'bar' is a known rung — the missing rule is that a measurement
// must be plausible for the rung it names, and for a rung with a DECLARED size the
// only plausible value is the declared one.
describe('a declared rung ignores the reported measurement entirely', () => {
  const geo = require(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'));
  const WINDOW = { x: 570, y: 686, width: 300, height: 130 };
  const shapeFor = (r) => {
    const known = !!(r && r.rung && geo.RUNGS[r.rung]);
    const rung = known ? r.rung : 'bar';
    const capW = Math.max(0, Math.round(WINDOW.width) - 8);
    const capH = Math.max(0, Math.round(WINDOW.height) - 8);
    const measured = known && geo.isMeasuredRung(rung);
    // A measured rung's report must still be plausible for a COLLAPSED rung —
    // A BAND: 3x the declared height clears a wrapped toast and rejects every
    // panel, and half of it rejects a box measured before it had a layout.
    const declaredH = (geo.RUNGS[rung] || {}).h || 46;
    const useH = measured && geo.measuresHeight(rung);
    // Too tall poisons the whole report (read while the surface was the PANEL);
    // too short poisons only the height (mid-ease up from the bar).
    const tooTall = measured && r.h > declaredH * 3;
    const plausibleH = !useH || (r.h >= declaredH / 2 && r.h <= declaredH * 3);
    // Nothing on the collapsed ladder is narrower than the resting bar, so a
    // narrower report is a box measured before it had a layout.
    const minW = (geo.RUNGS.bar || {}).w || 46;
    const wantW = (measured && !tooTall && r.w >= minW) ? Math.min(Math.round(r.w), capW) : undefined;
    const wantH = (useH && !tooTall && plausibleH && r.h > 0) ? Math.min(Math.round(r.h), capH) : undefined;
    return geo.toWindowSpace(geo.inflate(geo.shapeForRung(rung, WINDOW, { w: wantW, h: wantH }), 1), WINDOW);
  };

  it('the exact field report no longer produces a slab', () => {
    const s = shapeFor({ rung: 'bar', w: 397, h: 723 });
    expect(s).toEqual(shapeFor({ rung: 'bar', w: 52, h: 11 }));
    expect(s.w).toBeLessThanOrEqual(56);
    expect(s.h).toBeLessThanOrEqual(14);
  });

  it('a declared rung is immune to ANY reported size', () => {
    for (const rung of ['bar', 'pill', 'dictation', 'command', 'processing']) {
      const sane = shapeFor({ rung, w: geo.RUNGS[rung].w, h: geo.RUNGS[rung].h });
      for (const [w, h] of [[397, 723], [9999, 9999], [1, 1], [0, 0]]) {
        expect(shapeFor({ rung, w, h }), `${rung} moved for a reported ${w}x${h}`).toEqual(sane);
      }
    }
  });

  it('busy and notify DO keep their measurements — that is why the mirror exists', () => {
    expect(shapeFor({ rung: 'busy', w: 280, h: 46 }).w).toBe(282);
    expect(shapeFor({ rung: 'notify', w: 300, h: 88 }).h).toBe(90);
    // …still bounded by the window, so even these cannot become a slab.
    expect(shapeFor({ rung: 'notify', w: 9999, h: 9999 }).h).toBeLessThan(WINDOW.height);
  });
});

// ── the renderer must not measure mid-morph ──────────────────────────────────
describe('surface-state refuses to report a mid-morph measurement', () => {
  const SS = readFileSync(path.join(DESKTOP, 'surface-state.js'), 'utf8');

  it('reportSize bails while the body says morphing or expanded', () => {
    const fn = SS.slice(SS.indexOf('function reportSize()'));
    const body = fn.slice(0, fn.indexOf('\n  }'));
    expect(body).toMatch(/qm-morphing/);
    expect(body).toMatch(/qm-expanded/);
    // The bail must come BEFORE the measurement, or it reports the panel anyway.
    expect(body.indexOf('qm-morphing')).toBeLessThan(body.indexOf('offsetWidth'));
  });

  it('a refused report is RETRIED, not dropped', () => {
    // Dropping it is what made a stale rung stick — the bug the convergence
    // report exists to close. Bounded so it cannot spin forever.
    const set = SS.slice(SS.indexOf('function setState('));
    expect(set).toMatch(/if \(!reportSize\(\) && \+\+tries < \d+\)/);
    expect(set).toMatch(/setTimeout\(converge,/);
  });

  it('reportSize returns a boolean so the caller can tell', () => {
    const fn = SS.slice(SS.indexOf('function reportSize()'));
    const body = fn.slice(0, fn.indexOf('\n  }'));
    expect(body).toMatch(/return true;/);
    expect(body).toMatch(/return false;/);
  });
});

// ── the Windows glass carries its own ground ─────────────────────────────────
//
// Acrylic tints what is BEHIND the window, and every `body.qm-glass` CSS rule
// sets the DOM fill transparent (deliberately — the fill was the second thing
// being rendered). Over a white page the acrylic lands near-white and the
// surface, and its text, vanish. The native module has a colour sprite ABOVE
// the backdrop and INSIDE the same clip; the fix is to pass it, defaulted in
// ONE place so four call sites cannot drift, and Windows-only because macOS
// gets its ground from the NSVisualEffectView material itself.
describe('setMaterial defaults a tint on Windows', () => {
  const SRC = readFileSync(BACKDROP_JS, 'utf8');

  it('injects GLASS_TINT, gated on IS_WIN and skipped for material:none', () => {
    const fn = SRC.slice(SRC.indexOf('function setMaterial(win, material)'),
                         SRC.indexOf("return _call('setMaterial'"));
    expect(fn).toMatch(/IS_WIN/);
    expect(fn).toMatch(/o\.material !== 'none'/);
    expect(fn).toMatch(/o\.tint === undefined/);       // an explicit tint wins
    // `_glassTint`, the live binding — the Settings glass slider reassigns it,
    // so a frozen module constant would leave this path on the boot value.
    expect(fn).toMatch(/o\.tint = _glassTint/);
    // Still frozen per value, but held in a `let` the glass slider reassigns —
    // a module const would leave this path painting the boot alpha forever.
    expect(SRC).toMatch(/let _glassTint = Object\.freeze\(/);
    // The VALUE is the main window's WCA tint, because the strip and the
    // overlay are one surface on two engines — see glass-parity.test.js, where
    // that equivalence is asserted against the packed ABGR word. It used to be
    // a strip-only 0.62, which is what made the strip read darker.
    expect(SRC).toMatch(/\{ r: 24, g: 20, b: 20, a: 0\.349 \}/);
    expect(SRC, 'the strip-only default is gone').not.toMatch(/\{ r: 10, g: 10, b: 14, a: 0\.62 \}/);
  });

  it('is overridable at runtime without a rebuild', () => {
    // It is a judgement about pixels on a machine we cannot see, so dialling it
    // must cost one restart, not a round trip.
    expect(SRC).toMatch(/QM_GLASS_TINT/);
    expect(SRC).toMatch(/function _tintFromEnv\(\)/);
  });

  it('the native side re-applies the tint on every setMaterial, not just attach', () => {
    // setMaterial is called on every collapse/expand; a tint applied only at
    // attach would be dropped the first time the material is re-asserted.
    const cpp = readFileSync(path.join(DESKTOP, 'native', 'qm-backdrop', 'src', 'backdrop.cpp'), 'utf8');
    const setMat = cpp.slice(cpp.indexOf('Napi::Value SetMaterial'));
    expect(setMat.slice(0, 600)).toMatch(/ReadTint\(/);
    expect(setMat.slice(0, 600)).toMatch(/ApplyTint\(/);
  });
});
