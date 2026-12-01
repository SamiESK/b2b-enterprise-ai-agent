import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── Window-morph regression suite (pill ⇄ strip) ──────────────────────────────
//
// The morph spans the Electron MAIN process (desktop/lib/windowManager.js tweens
// the WINDOW's bounds), the strip renderer (desktop/src/strip/ipc-handlers.js
// reacts to 'surface-morph' / 'strip-glass'), the main-side IPC surface
// (desktop/ipc/strip.js + desktop/preload-strip.js) and the CSS that paints the
// box (desktop/css/surface-morph.css).
//
// None of that is importable here: windowManager.js needs `electron`
// (BrowserWindow/screen) at module load, ipc-handlers.js runs its side effects
// against a live `window.stripAPI` preload bridge, and the CSS is never parsed by
// JS at all. So — exactly like server/__tests__/memory-stale-facts.test.js and
// security-audit-batch*.test.js — these are SOURCE-SHAPE assertions: each one
// pins a specific regression that was diagnosed and fixed, phrased structurally
// (property sets, rule blocks, guarded call sites) so that reverting the fix
// fails while harmless reformatting/renaming does not.
//
// Location note: desktop/vite.config.js scopes vitest to
// `overlay/__tests__/**/*.test.js`, so this file lives there even though the code
// it pins is main-process + strip-renderer.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// src/overlay/__tests__ → desktop/
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const read = (...p) => readFileSync(path.join(DESKTOP, ...p), 'utf8');

/** Drop comments so an assertion can never be satisfied (or defeated) by prose.
 *  The `[^:"'\`\\]` guard in front of `//` keeps `https://` URLs intact. */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '\n')
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, '$1');
}

/** Whitespace-insensitive view of a snippet — lets assertions ignore wrapping,
 *  indentation and line breaks while still pinning structure. */
const squeeze = (s) => s.replace(/\s+/g, '');

/** Source text of a top-level `function name(…) {…}` or `const name = (…) => {…}`,
 *  braces matched. Comments are stripped first, so bodies are code-only. */
function fnSource(rawSrc, name) {
  const src = stripComments(rawSrc);
  const re = new RegExp(
    `(?:function\\s+${name}\\s*\\()|(?:(?:const|let|var)\\s+${name}\\s*=\\s*(?:async\\s*)?[\\w(])`,
  );
  const m = re.exec(src);
  expect(m, `could not locate ${name}() in source`).toBeTruthy();
  const open = src.indexOf('{', m.index);
  expect(open).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
  }
  throw new Error(`unbalanced braces while extracting ${name}()`);
}

/** Very small CSS rule splitter: [{ selector, body }]. Nested at-rule wrappers
 *  (@media) are skipped over, and their inner rules come back individually. */
function cssRules(rawCss) {
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '\n');
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selector: m[1].trim().replace(/\s+/g, ' '),
    body: m[2].trim(),
  }));
}

const windowManagerSrc = read('lib', 'windowManager.js');
const stripHandlersSrc = read('src', 'strip', 'ipc-handlers.js');
const stripIpcSrc      = read('ipc', 'strip.js');
const preloadStripSrc  = read('preload-strip.js');
const morphCss         = read('css', 'surface-morph.css');
const collapsedPillCss = read('css', 'collapsed-pill.css');

// ─────────────────────────────────────────────────────────────────────────────
// REGRESSION 1 — the 8px hand-off jump.
//
// _barRect() is where the morph starts and ends. It must describe where the
// resting sliver ACTUALLY paints inside the pill window, which is 8px above the
// window's bottom because #collapsedView has `padding-bottom: 8px`. Dropping the
// pad (to let the bar share the panel's bottom edge) made the tween's endpoint
// disagree with the normal pill window by 8px, so the hand-off between the two
// windows was a visible jump instead of being pixel-identical.
// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// REGRESSION: expand started the morph from _barRect() — the resting 52x11
// sliver — no matter what the surface actually looked like. Since the strip is
// almost always opened from the HOVERED pill (132x46) or a command/dictation
// pill (150x46), the first thing an open did was snap the window down to a 7px
// sliver, destroying the pill the user had just clicked, and only then grow.
// That is the "it's two separate things / it doesn't expand out of the pill"
// report: the pill never becomes the panel, it is deleted and replaced.
// ─────────────────────────────────────────────────────────────────────────────
describe('expand starts from the shape actually on screen', () => {
  const src = stripComments(windowManagerSrc);
  const surfaceRectSrc = fnSource(windowManagerSrc, '_surfaceRect');

  it('expandStrip morphs from _surfaceRect(), not the resting bar', () => {
    expect(src, '_surfaceRect must exist').toMatch(/function\s+_surfaceRect\s*\(/);
    expect(squeeze(src), 'expand must not hardcode the resting bar as its start')
      .toMatch(/constfrom=_surfaceRect\(\)/);
    expect(squeeze(src)).not.toMatch(/constfrom=_barRect\(\)/);
  });

  it('_surfaceRect reads the live rung mirrored from the renderer', () => {
    expect(surfaceRectSrc).toMatch(/state\.pillRung/);
  });

  it('_surfaceRect falls back to the bar when there is no rung, or it IS the bar', () => {
    expect(surfaceRectSrc).toMatch(/return\s+_barRect\(\)/);
    expect(squeeze(surfaceRectSrc)).toMatch(/rung===['"]bar['"]/);
  });

  // Anchored inside the pill window like the bar, so the growth still reads as
  // coming out of the pill's spot rather than from a corner. The placement maths
  // (pad on the anchored edge(s), centred axes centred, the 8px pad) now lives
  // in surfaceGeometry.shapeForRung — the tested pure module — and this function
  // must DELEGATE to it with the live anchor rather than hand-roll the old
  // bottom-centred formula, which was only correct for one of the 8 anchors.
  it('_surfaceRect delegates placement to shapeForRung with the live anchor', () => {
    expect(surfaceRectSrc).toMatch(/shapeForRung\(/);
    expect(surfaceRectSrc).toMatch(/_pillAnchor\(\)/);
    // The measured rung size still rides through as overrides.
    expect(squeeze(surfaceRectSrc)).toMatch(/\{w:r\.w,h:r\.h,anchor:_pillAnchor\(\)\}/);
    // …and the hand-rolled bottom-centring is GONE — reintroducing it would
    // freeze the surface at the bottom-centre whatever the anchor says.
    expect(squeeze(surfaceRectSrc)).not.toMatch(/\(p\.width-w\)\/2/);
    expect(squeeze(surfaceRectSrc)).not.toMatch(/p\.height-pad-h/);
  });

  // The renderer has to actually report it, or _surfaceRect is always the bar.
  it('the renderer reports its rung and main stores it', () => {
    expect(read('surface-state.js')).toMatch(/reportRung/);
    expect(read('preload-strip.js')).toMatch(/reportRung:.*ipcRenderer\.send\(\s*["']pill-rung["']/);
    expect(read('ipc', 'pill.js')).toMatch(/ipcMain\.on\(\s*["']pill-rung["']/);
  });
});

// BAR STRAIGHT TO PANEL. The collapse used to pin the hover-pill whenever the
// cursor was parked where the pill lands, so a close was panel→bar (Mercury)
// and then 0.9s later bar→pill (the hover ladder) — the "shrinks small, then a
// pill pops back" two-step. Now a close always rests on the bar, and the hover
// tracker is blocked from re-opening until the cursor LEAVES the zone once, so
// the pill only returns on a deliberate hover — one Mercury motion each way.
describe('collapse rests on the BAR — no auto hover-pill two-step', () => {
  const src = squeeze(stripComments(windowManagerSrc));

  it('there is a single shared cursor-over-pill hit-test', () => {
    expect(windowManagerSrc).toMatch(/function\s+_cursorOverCollapsedPill\s*\(/);
    // The hover tracker uses it; the old wide "132x46 + 10px slack" hand-rolled
    // test in the collapse is gone.
    expect(src).toMatch(/overPill=_cursorOverCollapsedPill\(b\)/);
    expect(src, 'collapse must not re-roll its own wider hit-test')
      .not.toMatch(/_overPill=_cur\.x>=_px-_m/);
  });

  it('rests on the bar — or the listening rung when dictation is live', () => {
    // READ FROM THE LADDER, not written down again (the sliver's size lived in a
    // third place once and drifted against surfaceGeometry and the CSS). A plain
    // close rests on the bar; a close MID-DICTATION rests on the 150x46 listening
    // rung instead, so the live waveform stays on screen rather than shrinking to
    // a sliver that only reappears on hover (issue 7).
    // pillListening is the renderer's own LISTENING mirror — the signal that
    // covers EVERY recording path (the strip's dictation button sets neither
    // flag). The two flags stay as a belt.
    expect(src).toMatch(/const_dictating=!!\(state\.pillListening\|\|state\.floatingPillRecording\|\|state\.stripMicRecording\)/);
    expect(src).toMatch(/_dictating\?\{rung:['"]dictation['"],\.\.\.surfaceGeometry\.RUNGS\.dictation\}:\{rung:['"]bar['"],\.\.\.surfaceGeometry\.RUNGS\.bar\}/);
    expect(src, 'collapse must not write a size down a third time')
      .not.toMatch(/\{rung:['"](?:bar|dictation)['"],w:\d/);
    expect(src, 'collapse must not pin the hover-pill rung')
      .not.toMatch(/rung:['"]pill['"],w:surfaceGeometry\.RUNGS\.pill\.w/);
  });

  it('collapse blocks the tracker from re-opening until the cursor leaves', () => {
    expect(src).toMatch(/state\.pillHoverBlockedUntilLeave=true/);
    // The tracker honours the block on hover, and clears it when the cursor
    // leaves the zone (a later hover is then deliberate and opens normally).
    expect(src).toMatch(/overPill&&state\.pillHoverBlockedUntilLeave/);
    expect(src).toMatch(/state\.pillHoverBlockedUntilLeave=false/);
  });

  it('the begin payload carries the resting rung to the renderer', () => {
    expect(src).toMatch(/restRung=expand\?undefined:\(state\.pillRung&&state\.pillRung\.rung\)/);
    expect(src, 'both payload branches must include it').toMatch(/w:pin\.width,h:pin\.height,restRung/);
  });

  it('the strip-view-mode channel carries the rung too — it fires last', () => {
    // THE SECOND CLOBBER. surface-morph set the content to the dictation rung
    // correctly, then this channel's _setViewMode fired a beat later WITHOUT the
    // rung and reset it to 'bar' — the pill landed on the listening capsule and
    // snapped back to the sliver, exactly the "silent pill until hover" report.
    // Both must carry the rung, so whichever wins lands the same shape.
    expect(src).toMatch(/strip-view-mode',\{mode:wantView,restRung\}/);
    // preload passes the whole payload through (not just a bare mode string)…
    expect(squeeze(read('preload-strip.js')))
      .toMatch(/onViewMode:\(cb\)=>ipcRenderer\.on\("strip-view-mode",\(_,data\)=>cb\(data\)\)/);
    // …and the handler unwraps { mode, restRung } (a bare string stays valid).
    const ipc = squeeze(read('src', 'strip', 'ipc-handlers.js'));
    expect(ipc).toMatch(/onViewMode\(\(data\)=>\{/);
    expect(ipc).toMatch(/restRung=\(data&&typeofdata===['"]object['"]\)\?data\.restRung:undefined/);
    expect(ipc).toMatch(/_setViewMode\(mode,restRung\)/);
  });

  it('holds the listening waveform until the box lands, then fades it in', () => {
    // The waveform + ✓/✕ are `inset:0` of #pill, so painting them WHILE the box
    // morphs put them at panel size and popped the buttons in before the motion
    // finished — the janky minimize-into-the-active-pill. Transparent through
    // the morph, faded in once the box is still (qm-morphing gone).
    const css = squeeze(collapsedPillCss);
    expect(css).toContain('body.qm-morphing#pill>#regionListening.visible{opacity:0;transition:none;}');
    expect(css).toMatch(/body:not\(\.qm-morphing\)#pill>#regionListening\.visible\{opacity:1;transition:opacity0\.16s/);
  });

  it('the renderer lands content on that rung instead of a hardcoded bar', () => {
    const sm = read('src', 'strip', 'state-machine.js');
    expect(sm).toMatch(/setViewMode\s*\(\s*mode\s*,\s*restRung\s*\)/);
    // pill/dictation/command pass through — dictation keeps the listening pill on
    // screen at close — and everything else falls back to the bar.
    expect(squeeze(sm)).toMatch(/COLLAPSE_RUNGS=\{pill:['"]pill['"],dictation:['"]dictation['"],command:['"]command['"]\}/);
    expect(squeeze(sm)).toMatch(/rung=mode===['"]expanded['"]\?['"]panel['"]:\(COLLAPSE_RUNGS\[restRung\]\|\|['"]bar['"]\)/);
    // …and the IPC handler forwards it (no arg-dropping wrapper).
    expect(squeeze(read('src', 'strip', 'ipc-handlers.js')))
      .toMatch(/_setViewMode=\(mode,restRung\)=>/);
  });
});

describe('_barRect — the 8px pad that keeps the pill hand-off pixel-identical', () => {
  const body = fnSource(windowManagerSrc, '_barRect');
  const geometrySrc = read('lib', 'surfaceGeometry.js');

  it('delegates the anchored placement to shapeForRung with the live anchor', () => {
    // The pad-hugging-the-anchored-edge maths has ONE home now — the tested
    // pure module — and _barRect is just its 'bar' rung at the live anchor.
    expect(body).toMatch(/_fullPillRect\(\)/);
    expect(squeeze(body)).toContain("surfaceGeometry.shapeForRung('bar',p,{anchor:_pillAnchor()})");
    // The hand-rolled maths is GONE: re-rolling `(p.width − w)/2` or
    // `p.height − pad − h` here would be correct at ONE of the 8 anchors only.
    expect(squeeze(body)).not.toContain('(p.width-w)/2');
    expect(squeeze(body)).not.toMatch(/p\.height-pad-h/);
    expect(body).not.toMatch(/\bpad\s*=\s*\d/);
  });

  it('the pad lives in surfaceGeometry as COLLAPSED_PAD = 8 (not 0, not dropped)', () => {
    expect(geometrySrc).toMatch(/COLLAPSED_PAD\s*=\s*8\b/);
    expect(geometrySrc).not.toMatch(/COLLAPSED_PAD\s*=\s*0\b/);
    // …and shapeForRung actually applies it as the default pad.
    expect(squeeze(stripComments(geometrySrc))).toContain('o.pad:COLLAPSED_PAD');
  });

  it('the bar rung is still the resting sliver', () => {
    // The ladder (surfaceGeometry.RUNGS) owns the size now; _barRect only names
    // the rung. If the sliver ever changes size, this and the CSS ladder must
    // move together.
    expect(squeeze(stripComments(geometrySrc))).toMatch(/bar:\{w:52,h:11\}/);
  });

  it('the pad matches the CSS it mirrors — #collapsedView padding-bottom: 8px', () => {
    // If this rule ever changes, surfaceGeometry's COLLAPSED_PAD has to change
    // with it; pinning both together is the point.
    const rule = cssRules(collapsedPillCss).find((r) => r.selector === '#collapsedView');
    expect(rule, '#collapsedView rule not found in collapsed-pill.css').toBeTruthy();
    expect(squeeze(rule.body)).toContain('padding-bottom:8px');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// REGRESSION 2 — the content pin must be SIZE ONLY.
//
// During the morph the panel is pinned at its final size so the growing window
// reveals already-laid-out content. An attempt to ALSO anchor it to bottom-centre
// (top:auto; bottom:0; left:50%; margin-left:-w/2) displaced the panel badly:
// those offsets resolve against .surface — which IS the window, and the window is
// small mid-morph — so the layer started far off to the left and slid right for
// the whole animation.
// ─────────────────────────────────────────────────────────────────────────────
describe('_pin (strip ipc-handlers) — pins SIZE only, never position', () => {
  const pinSrc = fnSource(stripHandlersSrc, '_pin');
  const unpinSrc = fnSource(stripHandlersSrc, '_unpin');
  const tokensCssSrc = read('css', 'strip', '01-tokens.css');
  const headerCssSrc = read('css', 'strip', '03-header.css');
  const resultCssSrc = read('css', 'strip', '05-result.css');

  /** Every CSS property the snippet writes, via either style API. */
  const writtenProps = (src) => new Set([
    ...[...src.matchAll(/setProperty\(\s*['"]([\w-]+)['"]/g)].map((m) => m[1]),
    ...[...src.matchAll(/\.style\.([\w-]+)\s*=/g)].map((m) => m[1]),
    ...[...src.matchAll(/\.style\.cssText/g)].map(() => 'cssText'),
  ]);

  // width/height override the layer's `width:100vw; height:100vh`, and --qm-vwb
  // freezes the strip's fluid-type basis (01-tokens.css) at the panel's final
  // width. Both exist for the same reason: anything sized off the VIEWPORT
  // re-resolves on every frame, because the viewport is the morphing window.
  it('writes exactly the size, the frozen vw basis and the CSS-fallback vars', () => {
    expect(writtenProps(pinSrc)).toEqual(
      new Set(['width', 'height', '--qm-vwb', '--qm-panel-w', '--qm-panel-h']),
    );
  });

  // The whole point of freezing --qm-vwb is undone if it outlives the morph.
  it('_unpin releases the frozen vw basis', () => {
    expect(unpinSrc).toMatch(/removeProperty\(\s*['"]--qm-vwb['"]\s*\)/);
  });

  // And it only works if the strip's fluid values actually read the basis
  // rather than bare vw — a single stray `Nvw` re-introduces the per-frame
  // re-typeset for whatever it sizes.
  it('the strip\'s fluid type/spacing is written against --qm-vwb, not bare vw', () => {
    for (const [name, src] of [['03-header.css', headerCssSrc], ['05-result.css', resultCssSrc]]) {
      expect(src, `${name} still uses --qm-vwb`).toMatch(/var\(--qm-vwb\)/);
      expect(src, `${name} has a bare Nvw that will sweep during the morph`)
        .not.toMatch(/[\d.]+vw/);
    }
    expect(tokensCssSrc, '--qm-vwb must default to 100vw so rest is unchanged')
      .toMatch(/--qm-vwb:\s*100vw/);
  });

  it('never sets a positioning/offset property (the bottom-centre regression)', () => {
    for (const prop of ['top', 'bottom', 'left', 'right', 'margin-left', 'marginLeft', 'inset', 'transform']) {
      expect(pinSrc, `_pin must not touch ${prop}`).not.toMatch(
        new RegExp(`['"\`.]${prop}['"\`]?\\s*[,=:)]`),
      );
    }
  });

  it('bails on a missing element or a non-positive size instead of pinning garbage', () => {
    expect(squeeze(pinSrc)).toMatch(/if\(!el\|\|!\(w>0\)\|\|!\(h>0\)\)return/);
  });

  it('the release list (_PIN) is the same size-only pair, so unpin is symmetric', () => {
    const pinList = stripComments(stripHandlersSrc).match(/_PIN\s*=\s*\[([^\]]*)\]/);
    expect(pinList).toBeTruthy();
    const props = [...pinList[1].matchAll(/['"]([\w-]+)['"]/g)].map((m) => m[1]);
    expect(new Set(props)).toEqual(new Set(['width', 'height']));
  });

  // The inline pin wins the cascade when it runs; the CSS rule is the fallback
  // for when it does not (dropped IPC, stale bundle). Both must exist — relying
  // on JS alone made the optimisation contingent on a message arriving AND the
  // renderer being rebuilt, which is how it silently regressed to a full
  // per-frame relayout.
  it('a declarative CSS fallback pins the layer from the same custom properties', () => {
    const layerRules = cssRules(morphCss)
      .filter((r) => r.selector.includes('qm-morphing') && /\.strip|\.layer|#strip/.test(r.selector));
    const pinRule = layerRules.find((r) => /width\s*:\s*var\(--qm-panel-w/.test(r.body));
    expect(pinRule, 'no CSS fallback pin keyed on --qm-panel-w').toBeTruthy();
    expect(pinRule.body).toMatch(/height\s*:\s*var\(--qm-panel-h/);
    // And it must never set POSITION — that regression stands.
    for (const r of layerRules) {
      expect(squeeze(r.body), `${r.selector} must not position the layer`)
        .not.toMatch(/(?:^|;)(?:top|bottom|left|right|margin-left):/);
    }
  });

  it('_pin feeds that fallback as well as the inline styles', () => {
    expect(pinSrc).toMatch(/--qm-panel-w/);
    expect(pinSrc).toMatch(/--qm-panel-h/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// REGRESSION 3 — 'strip-glass' dropped on the first expand.
//
// The renderer's onGlass listener lives in a deferred module bundle. Electron
// does not queue IPC, so a bare webContents.send() that lands while the page is
// still loading is dropped FOREVER. body.qm-glass then never gets set, the opaque
// pre-glass fill never lifts, and the strip reads as a flat dark box for the rest
// of the session (nothing re-sends until the next expand).
// ─────────────────────────────────────────────────────────────────────────────
describe("'strip-glass' — always sent through _sendWhenLoaded", () => {
  const src = stripComments(windowManagerSrc);

  it('has no bare webContents.send of strip-glass anywhere', () => {
    expect(src).not.toMatch(/webContents\s*\.\s*send\(\s*['"`]strip-glass/);
    expect(src).not.toMatch(/\.send\(\s*['"`]strip-glass/);
  });

  it('every strip-glass emission is a _sendWhenLoaded call', () => {
    const hits = [...src.matchAll(/['"`]strip-glass['"`]/g)];
    expect(hits.length).toBeGreaterThanOrEqual(2); // glass on (expand) + off (collapse)
    for (const m of hits) {
      const before = src.slice(Math.max(0, m.index - 120), m.index);
      expect(before, 'strip-glass emitted outside _sendWhenLoaded')
        .toMatch(/_sendWhenLoaded\(\s*[^,()]+,\s*$/);
    }
  });

  it('both directions go through it — on at expand, off at collapse', () => {
    expect(squeeze(src)).toContain("_sendWhenLoaded(win,'strip-glass',true)");
    expect(squeeze(src)).toContain("_sendWhenLoaded(win,'strip-glass',false)");
  });

  it('_sendWhenLoaded actually defers until did-finish-load (the mechanism)', () => {
    const body = fnSource(windowManagerSrc, '_sendWhenLoaded');
    expect(body).toMatch(/webContents\.isLoading\(\)/);
    expect(body).toMatch(/once\(\s*['"]did-finish-load['"]/);
    expect(body).toMatch(/isDestroyed\(\)/);
  });

  it('the other morph-critical signals keep using it too', () => {
    for (const channel of ['strip-view-mode', 'surface-morph']) {
      expect(squeeze(src), `${channel} must be deferred as well`)
        .toContain(`_sendWhenLoaded(win,'${channel}'`);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// REGRESSION 4 — no boot-pull reconcile for glass.
//
// _sendWhenLoaded fixes "page still loading", but onGlass lives in the deferred
// module bundle, so the push can still land after did-finish-load and before the
// listener attaches. The view-mode path already solved this by PULLING once at
// init (strip:get-view-mode); glass needs the identical mirror or the opaque
// pre-glass fill can stay up permanently.
// ─────────────────────────────────────────────────────────────────────────────
describe('glass boot-pull reconcile — mirrors the strip:get-view-mode pattern', () => {
  it('main exposes an authoritative strip:get-glass handler over its own state', () => {
    expect(stripIpcSrc).toMatch(/ipcMain\.handle\(\s*["']strip:get-glass["']/);
    // The handler grew a body: the renderer's pull is the one moment main KNOWS
    // the strip is alive to hear a push, so the slider state is re-applied
    // there (the window-create push raced this renderer's listener and lost —
    // which is how the CSS shade re-armed over the native tint). The answer
    // itself is still main's own state.
    const at = stripIpcSrc.indexOf('strip:get-glass');
    const handler = stripIpcSrc.slice(at, at + 900);
    expect(handler).toMatch(/return !!state\.stripGlass;/);
    expect(handler, 'and it re-pushes the slider on this handshake').toMatch(/applyGlassTint\(backdrop\.GLASS_TINT\.a\)/);
  });

  it('the preload bridge invokes that channel as getGlass()', () => {
    expect(preloadStripSrc).toMatch(/getGlass:\s*\(\)\s*=>\s*ipcRenderer\.invoke\(\s*["']strip:get-glass["']\s*\)/);
  });

  it('the renderer pulls once at init and applies qm-glass from the answer', () => {
    const pull = stripComments(stripHandlersSrc)
      .match(/stripAPI\.getGlass\?\.\(\)[\s\S]{0,220}/);
    expect(pull, 'no getGlass() boot pull in ipc-handlers.js').toBeTruthy();
    expect(pull[0]).toMatch(/\.then\(/);
    // Both entry points — the boot pull and main's push — go through one
    // applier, so the class change and the diagnostic that reports what the
    // panel ACTUALLY painted cannot come apart. What matters is that the pulled
    // answer drives body.qm-glass.
    expect(squeeze(pull[0])).toMatch(/_applyGlassFlag\(!!on,'pull'\)/);
    const stripped = stripComments(stripHandlersSrc);
    const applier = stripped.slice(stripped.indexOf('function _applyGlassFlag'));
    expect(squeeze(applier)).toMatch(
      /classList\.toggle\(['"]qm-glass['"],|classList\.add\(['"]qm-glass['"]\)/,
    );
    // toggle is preferred because it can also CLEAR a stale class; a bare add()
    // can only ever set it.
    expect(squeeze(applier)).toMatch(/classList\.toggle\(['"]qm-glass['"],!!on\)/);
    // And it reports the computed background — the one number that says which
    // of the two fills the panel is wearing.
    expect(applier).toMatch(/getComputedStyle\(el\)\.backgroundColor/);
    expect(applier, 'warn, so the forwarder passes it without a tag allowlist')
      .toMatch(/console\.warn/);
    // Never throw out of init if the bridge/handler is missing.
    expect(pull[0]).toMatch(/\.catch\(/);
  });

  it('main keeps state.stripGlass in sync with what it pushes (the pull must not lie)', () => {
    const src = stripComments(windowManagerSrc);
    expect(src).toMatch(/state\.stripGlass\s*=\s*true/);
    expect(src).toMatch(/state\.stripGlass\s*=\s*false/);
    // The flag is set before/with the push, so a later pull returns the truth.
    const on = src.indexOf('state.stripGlass = true');
    expect(squeeze(src.slice(on, on + 200))).toContain("_sendWhenLoaded(win,'strip-glass',true)");
  });

  it('the view-mode reconcile it mirrors is still intact (all three legs)', () => {
    expect(stripIpcSrc).toMatch(/ipcMain\.handle\(\s*["']strip:get-view-mode["']/);
    expect(preloadStripSrc).toMatch(/getViewMode:\s*\(\)\s*=>\s*ipcRenderer\.invoke\(\s*["']strip:get-view-mode["']\s*\)/);
    expect(stripHandlersSrc).toMatch(/stripAPI\.getViewMode\?\.\(\)/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// REGRESSION 5 — CSS radius fighting the window's NATIVE rounded corners.
//
// In window-morph mode the WINDOW is the animating box: it has its own ~8px
// native rounded corners (_applyDwmRoundedCorners) and native acrylic paints the
// full window RECT. Any CSS radius larger than the native one leaves the corner
// gap filled with bare glass — and sweeping from 999px (which clamps to
// min(w,h)/2, i.e. maximally round) made that gap enormous mid-morph: a dark dome
// inside a lighter rounded rect with bright wedges at every corner.
// ─────────────────────────────────────────────────────────────────────────────
describe('surface-morph.css — body.qm-winmorph holds a constant, small radius', () => {
  const winmorphRules = cssRules(morphCss).filter((r) => r.selector.includes('qm-winmorph'));

  it('has window-morph rules at all (guards against a silently gutted mode)', () => {
    expect(winmorphRules.length).toBeGreaterThan(0);
  });

  it('never transitions border-radius in window-morph mode', () => {
    for (const r of winmorphRules) {
      const transitions = [...r.body.matchAll(/transition[^:]*:([^;]*)/g)].map((m) => m[1]);
      for (const t of transitions) {
        expect(t, `${r.selector} must not animate border-radius`).not.toMatch(/border-radius/);
      }
    }
  });

  it('never sets the 999px stadium radius in window-morph mode', () => {
    for (const r of winmorphRules) {
      expect(squeeze(r.body), `${r.selector} must not use the 999px sweep radius`)
        .not.toMatch(/border-radius:999px/);
    }
  });

  it('pins the surface at the panel radius (24px) for the whole morph', () => {
    const radii = winmorphRules
      .filter((r) => /\.surface/.test(r.selector))
      .flatMap((r) => [...r.body.matchAll(/border-radius\s*:\s*([^;]+)/g)].map((m) => m[1].trim()));
    expect(radii.length).toBeGreaterThan(0);
    expect(radii).toContain('24px');
    // Only two values are allowed, and neither animates: 24px is the settled
    // panel radius, and 0 is used ONLY while .qm-morphing is on — a rounded
    // overflow clip on a box that resizes 25-56 times regenerates a mask over
    // the whole window every frame, where a plain rect takes the fast path.
    // The window's own native rounded corners cover the visual meanwhile.
    const settled = winmorphRules
      .filter((r) => /\.surface/.test(r.selector) && !r.selector.includes('qm-morphing'))
      .flatMap((r) => [...r.body.matchAll(/border-radius\s*:\s*([^;]+)/g)].map((m) => m[1].trim()));
    expect(new Set(settled), 'the settled winmorph radius must be a single constant')
      .toEqual(new Set(['24px']));
    for (const v of radii) expect(v).toMatch(/^(24px|0)\s*(!important)?$/);
  });

  it('does not transition width/height either — the window owns the size', () => {
    const surfaceRule = winmorphRules.find((r) => /\.surface\s*$/.test(r.selector));
    expect(surfaceRule, 'body.qm-winmorph .surface rule not found').toBeTruthy();
    const t = surfaceRule.body.match(/transition\s*:([^;]*)/);
    if (t) {
      expect(t[1]).not.toMatch(/\bwidth\b/);
      expect(t[1]).not.toMatch(/\bheight\b/);
    }
  });

  it('the 999px sweep still exists for the CSS-only ladder (fix is scoped, not global)', () => {
    // Sanity check on the scoping: the non-winmorph pill rungs keep their stadium
    // radius, so this suite fails for the right reason if someone deletes it here.
    const ladder = cssRules(morphCss).filter(
      (r) => /\.surface\.is-(bar|pill)/.test(r.selector) && !r.selector.includes('qm-winmorph'),
    );
    expect(ladder.some((r) => squeeze(r.body).includes('border-radius:999px'))).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// MERCURY — the renderer's half of the composition morph.
//
// On the native path the window is sized ONCE to a stage and the shape is
// animated inside it: by the DWM compositor for the glass, and here by a
// clip-path WAAPI animation for the DOM. The two must ride ONE curve, so main
// resolves the key frames (duration, per-segment easing, every box in px) once
// in lib/surfaceGeometry.js and ships them in the 'begin' payload. Everything
// below pins that the renderer consumes them rather than inventing its own —
// and that the cascade actually lets the animation win, which is where the
// naive version of this quietly fails.
// ─────────────────────────────────────────────────────────────────────────────
describe('Mercury in the renderer — WAAPI off main\'s key frames', () => {
  const src = stripComments(stripHandlersSrc);
  const startSrc = fnSource(stripHandlersSrc, '_mercStart');

  it('the key frames go to the GLASS; the DOM animates opacity only', () => {
    // The clip used to animate here too, mirroring the compositor. clip-path is
    // NOT compositor-animatable in Chromium, so that ran the DOM half on the
    // renderer's MAIN THREAD while the glass ran on the OS compositor — which is
    // why the morph never felt as fluid as the artifact it was modelled on.
    //
    // It was also clipping nothing: the content fade holds opacity at 0 through
    // the entire narrow phase (expand reveals at 80%, collapse is out by 20%,
    // and the box is already panel-sized at both). A STATIC clip at the
    // panel rect covers the only window where content is visible, because
    // `.surface` is laid out at STAGE size during the morph.
    expect(startSrc, 'the clip must not animate — that is main-thread work').not.toMatch(/surface\.animate\(/);
    expect(startSrc).toMatch(/surface\.style\.clipPath =/);
    expect(startSrc).toMatch(/layer\.animate\(/);
    // NOT a runtime-generated @keyframes rule: the values depend on the live
    // rung and the saved strip size, so that would mean building a rule and
    // inserting it into a stylesheet on every open — a full document style
    // recalc at the worst possible moment.
    expect(src).not.toMatch(/insertRule|createElement\(['"]style['"]\)|@keyframes/);
  });

  it('ONE SOURCE OF TRUTH — every number comes off the payload', () => {
    expect(startSrc).toMatch(/d\.frames/);
    expect(startSrc).toMatch(/d\.fade/);
    expect(startSrc).toMatch(/d\.stage/);
    expect(startSrc).toMatch(/duration: ms/);
    // No local copy of the duration, the curve, the multipliers or the reveal
    // point. A second copy is a second thing to drift.
    expect(startSrc).not.toMatch(/620|380|cubic-bezier|2\.4|1\.04|0\.44|0\.78/);
  });

  it('never applies the curve TWICE — the fade\'s effect easing is linear', () => {
    // An effect-level easing re-maps the whole timeline on top of the
    // per-key-frame curves; the compositor has no such notion, so the two
    // engines would part company on the very first segment. ONE effect now (the
    // fade) rather than two, since the clip no longer animates.
    expect((startSrc.match(/easing: 'linear'/g) || []).length).toBe(1);
    // The per-key-frame easing is copied through, never recomputed or shifted:
    // surfaceGeometry already shifted it from composition semantics to CSS.
    expect(squeeze(startSrc)).toContain('constease=f.easing||d.easing');
    expect(squeeze(startSrc)).toContain('if(ease)kf.easing=ease');
  });

  it('the content fade is OPACITY ONLY — the glass carries the shape', () => {
    // A transform (scale/translate) on the content was tried and reverted: the
    // glass is a SEPARATE native layer behind a heavy live DOM, so scaling the
    // content re-rasterised the whole conversation every frame AND made it slide
    // against a glass it can never stay pixel-locked to — laggy and jittery.
    // Opacity has no spatial relationship to the glass edges, so it cannot
    // desync visually and never re-rasterises; the shape is 100% the native
    // clip. The content fade must therefore NOT touch transform or scale.
    const fade = startSrc.slice(startSrc.indexOf('_mercFade = layer.animate'), startSrc.indexOf('_mercStop(); return false;'));
    expect(fade).not.toMatch(/transform:/);
    expect(fade).not.toMatch(/scale\(/);
    expect(squeeze(fade)).toContain('opacity:f.opacity');
    // …and the dead startTime sync (it threw — _mercShape is null now) stays gone.
    expect(squeeze(startSrc)).not.toContain('_mercFade.startTime=_mercShape.startTime');
  });

  it('animates clip-path, not width/height — zero layout per frame', () => {
    expect(startSrc).toMatch(/clipPath:/);
    // The only width/height tokens allowed are inside the transform string
    // (there are none) — the shape is the static clip, never a laid-out box.
    expect(startSrc).not.toMatch(/\bwidth:\s|\bheight:\s/);
    // The inset is built from the STAGE, which is how it stays the CSS twin of
    // the native RectangleClip (same box, same radius, same curve).
    // (_inset is an expression-bodied arrow returning a template literal, so it
    // is read by hand rather than through fnSource's brace matcher.)
    const inset = src.slice(src.indexOf('const _inset ='), src.indexOf('const _mercStart'));
    expect(squeeze(inset)).toContain('sw-f.x-f.w');
    expect(squeeze(inset)).toContain('sh-f.y-f.h');
    expect(inset).toMatch(/round \$\{f\.radius\}px/);
  });

  it('reads the live clip BEFORE cancelling — the interrupt must not snap', () => {
    // cancel() reverts to the base style, so a replacement built afterwards
    // would start from the resting shape instead of from mid-neck.
    const live = fnSource(stripHandlersSrc, '_liveClip');
    expect(live).toMatch(/getComputedStyle/);
    expect(live).toMatch(/clipPath/);
    const begin = src.slice(src.indexOf("if (phase === 'begin')"), src.indexOf("else if (phase === 'end')"));
    expect(begin.indexOf('_liveClip()')).toBeGreaterThan(-1);
    expect(begin.indexOf('_liveClip()')).toBeLessThan(begin.indexOf('_mercStart('));
    // …and the measured value replaces main's reconstructed key frame at 0.
    expect(squeeze(startSrc)).toContain('if(live)clip[0]=');
  });

  it('sets EXACTLY ONE of qm-mercury / qm-winmorph', () => {
    // Both at once is fatal: body.qm-winmorph's `.strip.layer { opacity: 1
    // !important }` outranks a WAAPI animation in the cascade, so the content
    // fade could never move and the strip would be revealed through the neck.
    expect(squeeze(src)).toContain("classList.toggle('qm-mercury',mercury)");
    expect(squeeze(src)).toContain("classList.toggle('qm-winmorph',!mercury)");
    // …and a payload without the frames falls back rather than half-applying.
    expect(squeeze(src)).toMatch(/d\.engine==='mercury'&&_mercStart\(d,live/);
  });

  it('releases the clip on end AND on the dropped-message backstop', () => {
    // fill:'forwards' holds the last key frame, so releasing the pin without
    // releasing the clip leaves the window carved to that shape forever.
    const release = fnSource(stripHandlersSrc, '_mercRelease');
    expect(release).toMatch(/_mercStop\(\)/);
    expect(release).toMatch(/classList\.remove\('qm-mercury'\)/);
    expect(fnSource(stripHandlersSrc, '_unpin')).toMatch(/_mercRelease\(\)/);
    const end = src.slice(src.indexOf("else if (phase === 'end')"));
    expect(end).toMatch(/_mercRelease\(\)/);
    // Mercury is a morph mode, not a resting one — but the settled EXPANDED
    // state must NOT hand back to qm-winmorph, the FALLBACK engine's class.
    // That is what kept the native path half-old, and it is load-bearing:
    // qm-winmorph's `.strip.layer { opacity: 1 !important }` is an author
    // important that outranks a WAAPI animation, so the next morph that failed
    // to start Mercury would pin the content fully visible over a clip that may
    // still be live. qm-native carries the same sizing with no morph rules.
    expect(squeeze(end)).toContain("if(_wasMercury)b.classList.add('qm-native')");
    expect(squeeze(end), 'the native path must never re-enter the old engine\'s class')
      .not.toContain("b.classList.add('qm-winmorph')");
    // The backstop still outlasts the longer of the two engines.
    expect(squeeze(src)).toContain('_morphSafety=setTimeout(_unpin,1200)');
  });

  it('the stage lift is a TRANSFORM, never an offset — 2D and signed now', () => {
    // The layer's offsets (the per-anchor pin) are load-bearing; an earlier
    // attempt to re-anchor them threw the panel a width sideways. The lift is
    // {x, y} SIGNED (stage anchor point → big end's anchor point), set as the
    // two vars --qm-lift-x/--qm-lift-y and consumed only inside `transform`.
    expect(startSrc).toMatch(/--qm-lift-x/);
    expect(startSrc).toMatch(/--qm-lift-y/);
    // A legacy NUMERIC lift from an older main maps to {x: 0, y: -lift}.
    expect(squeeze(startSrc)).toContain('{x:0,y:-(d.lift||0)}');
    // The old scalar --qm-stage-lift is GONE everywhere — a leftover setter or
    // rule would double-apply the ride.
    expect(stripHandlersSrc).not.toMatch(/--qm-stage-lift/);
    expect(morphCss).not.toMatch(/--qm-stage-lift/);
    // …and _mercRelease clears BOTH vars, so a settled surface never keeps a ride.
    const release = fnSource(stripHandlersSrc, '_mercRelease');
    expect(release).toMatch(/removeProperty\('--qm-lift-x'\)/);
    expect(release).toMatch(/removeProperty\('--qm-lift-y'\)/);
    const lift = cssRules(morphCss).filter((r) => /--qm-lift-x/.test(r.body));
    expect(lift.length, 'no rule consumes --qm-lift-x').toBeGreaterThan(0);
    for (const r of lift) {
      expect(r.body).toMatch(/transform\s*:/);
      expect(squeeze(r.body)).not.toMatch(/(?:^|;)(?:top|bottom|left|right|margin-left):/);
    }
  });
});

describe('surface-morph.css — body.qm-mercury is its own mode', () => {
  const mercRules = cssRules(morphCss).filter((r) => r.selector.includes('qm-mercury'));

  it('exists at all (guards against a silently gutted mode)', () => {
    expect(mercRules.length).toBeGreaterThan(3);
  });

  it('leaves the qm-winmorph block completely alone', () => {
    // The fallback path is verbatim, and it has its own regression suite above
    // — a qm-mercury rule must never be written by widening a winmorph one.
    for (const r of mercRules) {
      expect(r.selector, `${r.selector} must not also key on qm-winmorph`)
        .not.toMatch(/qm-winmorph/);
    }
  });

  it('gives the surface NO border-radius — the animated inset owns the corners', () => {
    const surface = mercRules.find((r) => /\.surface\s*$/.test(r.selector));
    expect(surface, 'body.qm-mercury .surface rule not found').toBeTruthy();
    const radius = (surface.body.match(/border-radius\s*:\s*([^;]+)/) || [])[1];
    expect(radius, 'a static radius would clip the flood back to 24px').toMatch(/^0\b/);
    // …and it must not transition anything: two of these properties are being
    // animated, and a transition would fight the animation for the same one.
    expect(squeeze(surface.body)).toContain('transition:none');
    expect(surface.body).toMatch(/will-change\s*:\s*clip-path/);
  });

  it('NEVER puts !important on the content layer\'s opacity', () => {
    // An important AUTHOR declaration outranks a WAAPI animation in the
    // cascade. Making the layer "definitely visible" here would pin the strip
    // visible through the neck — the exact failure the bracketed fade prevents.
    for (const r of mercRules) {
      if (!/\.strip|\.layer/.test(r.selector)) continue;
      const op = r.body.match(/opacity\s*:[^;]*/g) || [];
      for (const decl of op) {
        expect(decl, `${r.selector}: ${decl}`).not.toMatch(/!important/);
      }
    }
  });

  it('kills the staggered content delays — at 140/180ms the box is a 66px column', () => {
    const delayed = mercRules.filter((r) => /transition-delay|panel-fade/.test(r.selector + r.body));
    expect(delayed.length).toBeGreaterThan(0);
    for (const r of delayed) {
      const d = (r.body.match(/transition-delay\s*:\s*([^;]+)/) || [])[1];
      if (d) expect(d.trim()).toMatch(/^0s?$/);
    }
    const fade = mercRules.find((r) => r.selector.includes('panel-fade'));
    expect(fade, 'the .18s panel-fade rise must be neutralised').toBeTruthy();
    expect(squeeze(fade.body)).toContain('transition:none');
  });

  it('keeps qm-morphing semantics — every collapsed-on-glass rule depends on it', () => {
    expect(mercRules.some((r) => r.selector.includes('qm-morphing'))).toBe(true);
    // And the renderer really does set it alongside qm-mercury.
    expect(squeeze(stripComments(stripHandlersSrc))).toContain("classList.add('qm-morphing')");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ONE ENGINE, END TO END, ON THE NATIVE PATH.
//
// The field capture that motivated this: expand logged `expand settled
// (mercury)` and the collapse that followed logged `collapse settled (surface
// morph)` with a `[strip-resize] 300 × 130` in front of it. Neither line was a
// fall-through — they were the literal proof that only ONE direction had been
// forked for Mercury, because expand and collapse were two hand-written copies
// of the same sequence and only one of them ever got fixed.
//
// These pin the shape that makes that class of drift impossible: one driver,
// one settle, one dispatch, and no old-engine class or rule reachable from the
// composition path.
// ─────────────────────────────────────────────────────────────────────────────
describe('the native path runs ONLY Mercury — both directions, one implementation', () => {
  const src = stripComments(windowManagerSrc);
  const driver = fnSource(windowManagerSrc, '_runSurfaceMorph');
  const expandSrc = stripComments(windowManagerSrc.slice(
    windowManagerSrc.indexOf('function expandStrip('),
    windowManagerSrc.indexOf('function collapseStrip('),
  ));
  const collapseSrc = stripComments(windowManagerSrc.slice(
    windowManagerSrc.indexOf('function collapseStrip('),
    windowManagerSrc.indexOf('function isMainWindowVisible('),
  ));

  it('expand and collapse share ONE implementation, not two copies', () => {
    expect(squeeze(expandSrc)).toContain("_runSurfaceMorph(win,'expand',from,to,{");
    expect(squeeze(collapseSrc)).toContain("_runSurfaceMorph(win,'collapse',_fromNow,_pillTo,{");
    // Neither caller may keep a private copy of anything the driver owns.
    for (const [label, s] of [['expandStrip', expandSrc], ['collapseStrip', collapseSrc]]) {
      for (const owned of ['_mercuryFor(', '_supersedeMercury(', '_startMercuryStage(',
        '_mercuryPayload(', '_runMercury(', '_tweenWindowBounds(', 'state.stripMorphing',
        "'strip-view-mode'"]) {
        expect(s, `${label} must not re-implement ${owned}`).not.toContain(owned);
      }
      // Reads of the view mode are fine (expand's "already open" branch); it is
      // the WRITE the driver owns, so both directions flip it at the same point
      // of the sequence. Collapse used to set it before the stage existed,
      // which left every collapsed-only path armed for the whole morph.
      expect(s, `${label} must not assign state.pillViewMode`).not.toMatch(/state\.pillViewMode\s*=[^=]/);
    }
    // …and the driver really is where all of it lives.
    for (const owned of ['_mercuryFor(', '_supersedeMercury();', '_startMercuryStage(win, mercury)',
      '_mercuryPayload(mercury, mode', '_runMercury(win, mercury',
      'state.stripMorphing = true', "'strip-view-mode'"]) {
      expect(driver, `the driver must own ${owned}`).toContain(owned);
    }
  });

  it('BOTH directions log "(mercury)" from the same template', () => {
    // The hardcoded `collapse settled (surface morph)` is exactly what made a
    // pure-Mercury run look like a dual-path bug.
    expect(driver).toMatch(/\[winmgr\] \$\{mode\} start \(\$\{mercury \? 'mercury' : 'instant \(no native glass\)'\}\)/);
    expect(driver).toMatch(/\[winmgr\] \$\{mode\} settled \(\$\{engine\}\)/);
    expect(driver).toContain("_settled('mercury')");
    expect(driver).toContain("_settled('instant')");
    expect(src, 'no hardcoded engine name may survive in a settle log')
      .not.toMatch(/settled \((surface morph|window morph|mercury)\)/);
  });

  it('a Mercury morph issues exactly ONE setBounds, and it is the stage', () => {
    // Everything before the settle. `_startMercuryStage` is the single
    // box-sizing call on the Mercury path; the tween's `setBounds(from)` is
    // reachable only on the `else expand` branch, and `_tweenWindowBounds`
    // itself is dispatched only when `mercury` is null.
    const head = driver.slice(0, driver.indexOf('const _settled'));
    const calls = head.match(/win\.setBounds\(/g) || [];
    expect(calls.length, 'the driver body may hold only the tween start').toBe(1);
    expect(squeeze(head)).toContain('elseif(expand){try{win.setBounds(from);}catch{}}');
    expect(squeeze(head)).toContain('if(mercury)_startMercuryStage(win,mercury);');
    const stage = fnSource(windowManagerSrc, '_startMercuryStage');
    expect((stage.match(/setBounds\(/g) || []).length).toBe(1);
    // …and the collapse hooks that run before the settle touch no bounds at all.
    const beforeSettle = collapseSrc.slice(0, collapseSrc.indexOf('settle: (mercury)'));
    expect(beforeSettle).not.toMatch(/setBounds/);
  });

  it('the settle clears the morph flag LAST — so [strip-resize] cannot fire', () => {
    const settle = driver.slice(driver.indexOf('const _settled'));
    // Body → 'end' → flag → log. The flag clear must come after the direction's
    // own chrome/bounds restore, which is what emits the resizes.
    expect(settle.indexOf('h.settle(merc)')).toBeLessThan(settle.indexOf('MORPH_SETTLE_HOLD_MS'));
    expect(settle).toMatch(/setTimeout\(\(\) => \{ state\.stripMorphing = false; \}, MORPH_SETTLE_HOLD_MS\)/);
    expect(src).toMatch(/const MORPH_SETTLE_HOLD_MS = \d+/);
    // The handler it protects still bails on the flag, and it is still the old
    // engine's backstop — under Mercury nothing may reach it mid-morph.
    const resize = windowManagerSrc.slice(windowManagerSrc.indexOf("win.on('resize'"));
    expect(squeeze(stripComments(resize.slice(0, 260)))).toContain('if(state.stripMorphing)return;');
    expect(resize.slice(0, 1600)).toMatch(/\[strip-resize\]/);
  });

  it("the 'end' message is sent only once the window has landed", () => {
    // The renderer's `_mercRelease` cancels the fill:'forwards' clip the moment
    // it arrives, so sending this early unclips the surface while the window is
    // still the stage. Collapse used to send it two statements before its own
    // chrome+bounds restore.
    const settle = driver.slice(driver.indexOf('const _settled'));
    expect(settle.indexOf('h.settle(merc)'))
      .toBeLessThan(settle.indexOf("_sendWhenLoaded(win, 'surface-morph', { phase: 'end', mode })"));
  });

  it('the collapse settle forks on the ENGINE, not on process.platform', () => {
    const settle = collapseSrc.slice(collapseSrc.indexOf('settle: (mercury)'));
    expect(settle).toMatch(/if \(mercury\) \{/);
    // Every engine verdict in this file comes from backdrop.isNativeShape, and
    // `mercury` is derived from it inside _mercurySpec — never re-derived here.
    expect(fnSource(windowManagerSrc, '_mercurySpec'))
      .toMatch(/if \(!backdrop\.isNativeShape\(win\)\) return (?:null|_bail\()/);
    expect(collapseSrc).not.toMatch(/process\.platform === 'win32' && backdrop/);
  });

  it('the old tween engine is DELETED — one animation, Mercury', () => {
    // The per-frame window-resize morph is gone. On the non-native fallback the
    // morph now SNAPS instantly to the target instead of tweening the OS window
    // ~30x/second — a clean cut is strictly better than the stutter, and every
    // machine with the native glass takes the Mercury path anyway. So the tween
    // engine and its helpers no longer exist in the source at all.
    for (const gone of ['_tweenWindowBounds', '_frameMs', '_ease', 'MORPH_MS']) {
      expect(src, `${gone} must no longer appear — the tween engine is deleted`)
        .not.toMatch(new RegExp(gone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    // The `else` of the engine dispatch is the instant snap, not a tween.
    expect(squeeze(driver)).toContain("else{try{win.setBounds(to);}catch{}_settled('instant');}");
    // …and the fallback's own classes/rules are untouched.
    expect(morphCss).toMatch(/body\.qm-winmorph\.qm-morphing \.surface > \.strip\.layer \{[^}]*opacity: 1 !important/);
  });
});

describe('the renderer never mixes the two engines on one element', () => {
  const src = stripComments(stripHandlersSrc);
  const begin = src.slice(src.indexOf("if (phase === 'begin')"), src.indexOf("} else if (phase === 'end')"));
  const end = src.slice(src.indexOf("} else if (phase === 'end')"));

  it('qm-winmorph is never applied on the Mercury path', () => {
    // Two call sites, and both must be conditional on Mercury having FAILED.
    const hits = [...src.matchAll(/classList\.(add|toggle)\('qm-winmorph'[^)]*\)/g)].map((m) => m[0]);
    expect(hits.length, 'qm-winmorph is written in more places than expected').toBe(1);
    expect(squeeze(hits[0])).toBe("classList.toggle('qm-winmorph',!mercury)");
    // The settled expanded state gets Mercury's OWN class instead.
    expect(squeeze(end)).toContain("if(_wasMercury)b.classList.add('qm-native')");
    // …and a new morph always drops it, so it can never coexist with qm-mercury.
    expect(squeeze(begin)).toContain("b.classList.remove('qm-native')");
    expect(squeeze(end)).toContain("b.classList.remove('qm-native')");
  });

  it('a failed _mercStart cannot leave a live forwards-filled clip underneath', () => {
    // The precise "half new, half old" frame: `_mercStart` returns false from
    // three early-outs BEFORE its internal `_mercStop`, so a clip from the
    // previous Mercury morph is still carving the surface while qm-winmorph's
    // `opacity: 1 !important` pins the content fully visible over it.
    expect(squeeze(begin)).toContain('if(!mercury)_mercRelease();');
    expect(begin.indexOf('if (!mercury) _mercRelease();'))
      .toBeLessThan(begin.indexOf("classList.toggle('qm-winmorph'"));
  });

  it('morph mode comes off BEFORE the animations are cancelled', () => {
    // `_mercRelease` cancels both effects, reverting the elements to base style
    // in that tick. While qm-morphing is still on, the Mercury block holds
    // `transition: none` on the layer; dropping it afterwards re-enables the
    // ladder's .22s opacity transition in the same tick the animated value
    // disappears — a CSS transition and a WAAPI animation on one property.
    expect(end.indexOf("b.classList.remove('qm-morphing')"))
      .toBeLessThan(end.indexOf('_mercRelease()'));
    // …and the no-transition frame is armed first either way.
    expect(end.indexOf("b.classList.add('qm-nosnap')"))
      .toBeLessThan(end.indexOf("b.classList.remove('qm-morphing')"));
  });

  it('no renderer entry point can resize the window mid-morph', () => {
    // adjustHeight() is the renderer→window-resize path, and under Mercury the
    // window is the STAGE. Main double-guards `strip:set-height`, but the
    // renderer must not be issuing it at all: the other three morph-adjacent
    // call sites already carry this check.
    const fadeSrc = stripComments(read('src', 'strip', 'fade.js'));
    const adjust = fnSource(read('src', 'strip', 'fade.js'), 'adjustHeight');
    expect(squeeze(adjust)).toContain("classList.contains('qm-morphing')");
    expect(adjust.indexOf('qm-morphing')).toBeLessThan(adjust.indexOf('setHeight'));
    expect(fadeSrc).toMatch(/stripAPI\.setHeight/);
    // main goes further than a mid-morph guard now: the strip is ONE FIXED SIZE,
    // so `strip:set-height` is registered as a bare no-op and main never resizes
    // on it at all. That is strictly stronger than the old `stripMorphing` guard —
    // there is no resize body left to guard, in or out of a morph.
    const ipcNoComments = stripComments(stripIpcSrc);
    expect(ipcNoComments).toMatch(/ipcMain\.on\(\s*["']strip:set-height["']/);
    const setHeightHandler =
      /ipcMain\.on\(\s*["']strip:set-height["']\s*,\s*\([^)]*\)\s*=>\s*\{([\s\S]*?)\}\s*\)/
        .exec(ipcNoComments);
    expect(setHeightHandler, 'strip:set-height handler not found').toBeTruthy();
    const body = setHeightHandler[1];
    // A no-op body — just `return;` — and crucially it never touches the window.
    expect(squeeze(body)).toBe('return;');
    expect(body).not.toMatch(/setBounds|setSize/);
  });
});

describe('surface-morph.css — qm-native is the settled twin, qm-mercury the morph', () => {
  const nativeRules = cssRules(morphCss).filter((r) => /\bqm-native\b/.test(r.selector));
  const mercRules = cssRules(morphCss).filter((r) => r.selector.includes('qm-mercury'));

  it('exists, and supplies the settled panel sizing qm-winmorph used to lend it', () => {
    expect(nativeRules.length, 'body.qm-native must carry the settled sizing').toBeGreaterThan(2);
    const surface = nativeRules.find((r) => /\.surface\s*$/.test(r.selector));
    expect(surface, 'body.qm-native .surface rule not found').toBeTruthy();
    expect(squeeze(surface.body)).toContain('width:100%!important');
    expect(squeeze(surface.body)).toContain('height:100%!important');
    // The panel's arc must match windowManager's PANEL_RADIUS, or the corners
    // show bare glass outside the CSS curve.
    expect(squeeze(surface.body)).toContain('border-radius:24px');
    expect(squeeze(surface.body)).toContain('transition:none');
    expect(nativeRules.some((r) => /#collapsedView/.test(r.selector))).toBe(true);
    expect(nativeRules.some((r) => /\.pill-wrap/.test(r.selector))).toBe(true);
  });

  it('carries NO morph rules — it is a resting state', () => {
    for (const r of nativeRules) {
      expect(r.selector, `${r.selector} must not key on a morph class`)
        .not.toMatch(/qm-morphing|qm-mercury|qm-winmorph/);
      expect(r.body, `${r.selector} must not pin the content layer visible`)
        .not.toMatch(/opacity\s*:[^;]*!important/);
    }
  });

  it('the mid-morph chrome suppression covers EVERY collapsed rung', () => {
    // Scoped to `.is-bar` it missed the busy rung (surface-state.js reroutes a
    // collapse to `busy` whenever a turn is running) and the hovered pill —
    // both of which then painted an opaque fill across the whole stage.
    const supp = mercRules.find((r) => /\.surface:not\(\.is-panel\)/.test(r.selector));
    expect(supp, 'the Mercury chrome suppression must cover every collapsed rung').toBeTruthy();
    expect(supp.selector).toContain('qm-morphing');
    expect(squeeze(supp.body)).toContain('background:transparent!important');
    expect(squeeze(supp.body)).toContain('border-color:transparent!important');
    expect(squeeze(supp.body)).toContain('box-shadow:none!important');
    // The group-opacity half: `.pill { opacity: .93 }` isolates the stage into
    // a translucency group, and the `:not(.qm-morphing)` rescue is excluded by
    // definition while the morph runs.
    expect(squeeze(supp.body)).toContain('opacity:1!important');
    // The window-tween twin stays exactly as it was — the fallback is verbatim.
    const fallback = cssRules(morphCss).find(
      (r) => r.selector.includes('qm-winmorph') && r.selector.includes('.surface.is-bar'),
    );
    expect(fallback, 'the qm-winmorph .is-bar suppression must survive untouched').toBeTruthy();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// THE PILL ANCHOR — drag the pill, snap to the nearest of the 8 screen anchors.
//
// The renderer only detects the gesture (mousedown on the pill + a 6px
// threshold); main owns the whole drag — a cursor-follow loop, the mouseup
// snap, persistence, and the `pill-anchor` broadcast that re-lays-out the
// renderer. These pin the wiring across all five files. The anchored MATHS
// itself is unit-tested for real in surface-geometry.test.js ('the screen
// anchor — 8 positions, one maths'); what lives here is the plumbing that the
// pure module cannot see.
// ─────────────────────────────────────────────────────────────────────────────
describe('the pill anchor — drag to snap', () => {
  const src = squeeze(stripComments(windowManagerSrc));
  const floatingBtnSrc = read('floating-btn.js');
  const floatSq = squeeze(stripComments(floatingBtnSrc));
  const pillIpcSrc = read('ipc', 'pill.js');

  it('windowManager grows the three anchor functions', () => {
    expect(windowManagerSrc).toMatch(/function\s+setPillAnchor\s*\(/);
    expect(windowManagerSrc).toMatch(/function\s+startPillDrag\s*\(/);
    expect(windowManagerSrc).toMatch(/function\s+_snapPillToNearestAnchor\s*\(/);
    // …and exports the two public ones so ipc/pill.js can reach them.
    expect(src).toMatch(/setPillAnchor,/);
    expect(src).toMatch(/startPillDrag,/);
    // The drag hands off to the snap on mouseup.
    expect(src).toContain('_snapPillToNearestAnchor(store,win)');
  });

  it('the pill tracker skips while a drag owns the window position', () => {
    // The drag loop owns the window's position; a cursor-hop re-home or a hover
    // open/close mid-drag would fight it (the same reason it already skips
    // during a morph).
    expect(src).toContain('if(state.pillDragging)return;');
  });

  it('pillPositionFor is anchor-aware — no hardcoded bottom edge', () => {
    const fn = fnSource(windowManagerSrc, 'pillPositionFor');
    expect(fn).toMatch(/anchorFrac/);
    expect(fn).toMatch(/_pillAnchor\(\)/);
    // …and ORIENTED: the resting size comes from _pillWinSize() (vertical at
    // the side-centre anchors), never the raw PILL_W/PILL_H constants.
    expect(fn).toMatch(/_pillWinSize\(\)/);
    expect(squeeze(fn)).toContain('fx*(dw-winW)');
    expect(squeeze(fn)).toContain('fy*(dh-s.h)');
    // The old bottom-only formula is gone: `dy + dh − PILL_H` pinned the pill
    // to the bottom edge whatever the anchor said.
    expect(squeeze(fn)).not.toContain('dy+dh-PILL_H');
  });

  it('createPillWindow loads the saved anchor before the first placement', () => {
    const fn = fnSource(windowManagerSrc, 'createPillWindow');
    const sq = squeeze(fn);
    expect(sq).toContain("store.get('pillAnchor')");
    // Loaded BEFORE the first pillPositionFor call, or the pill boots at the
    // default corner and jumps once the anchor arrives.
    expect(sq.indexOf("store.get('pillAnchor')"))
      .toBeLessThan(sq.indexOf('pillPositionFor(display)'));
    // …and the renderer is told at did-finish-load so its layout classes match.
    expect(sq).toContain('"pill-anchor",_pillAnchor()');
  });

  it('the morph payload lift defaults to the OBJECT form', () => {
    // A scalar default (0) would be read by the renderer's legacy branch as
    // "ride above the stage bottom by 0" — harmless today, but the object is
    // the contract and the payload must speak it.
    expect(src).toContain('lift:spec.stage.lift||{x:0,y:0}');
  });

  it('_panelBoundsFromPill places the panel by the BAR\'s anchor point', () => {
    const fn = fnSource(windowManagerSrc, '_panelBoundsFromPill');
    expect(fn).toMatch(/_barRect\(\)/);
    expect(fn).toMatch(/anchorFrac/);
    expect(squeeze(fn)).toContain('ax-fx*w');
    expect(squeeze(fn)).toContain('ay-fy*h');
    // The old bottom-centre-only variables are gone.
    expect(fn).not.toMatch(/pillBottom/);
    expect(fn).not.toMatch(/\bcx\b/);
  });

  it('ipc/pill.js wires pill-drag-start to windowManager.startPillDrag', () => {
    expect(pillIpcSrc).toMatch(/ipcMain\.on\(\s*["']pill-drag-start["']/);
    expect(squeeze(stripComments(pillIpcSrc))).toContain('windowManager.startPillDrag(store)');
  });

  it('preload-strip exposes pillDragStart and onPillAnchor', () => {
    expect(preloadStripSrc).toMatch(/pillDragStart:.*ipcRenderer\.send\(\s*["']pill-drag-start["']/);
    expect(preloadStripSrc).toMatch(/onPillDragEnded:.*ipcRenderer\.on\(\s*["']pill-drag-ended["']/);
    expect(preloadStripSrc).toMatch(/onPillAnchor:.*ipcRenderer\.on\(\s*["']pill-anchor["']/);
  });

  it('floating-btn arms on mousedown ANYWHERE in the collapsed window', () => {
    // DOCUMENT-level capture, not the pill element: no child (buttons, badges,
    // images, future elements) can eat the gesture — field-reported as "only
    // the mic/command buttons start the drag".
    expect(floatSq).toMatch(/document\.addEventListener\('mousedown',\(e\)=>\{if\(e\.button!==0\)return;if\(stripOpen\)return;_dragArm=/);
    expect(floatSq, 'the arm must be capture-phase').toMatch(/_dragArm=\{x:e\.screenX,y:e\.screenY\};\},true\)/);
    // 6px threshold, squared — below it the gesture is still a click.
    expect(floatSq).toContain('dx*dx+dy*dy<36');
    expect(floatSq).toContain('window.floatAPI.pillDragStart()');
  });

  it('dragging the OPEN strip shows the same grid and re-anchors on drop', () => {
    const src = squeeze(stripComments(windowManagerSrc));
    // The strip header is a native app-region drag, so main watches 'move'
    // bursts: grid + nearest-slot highlight while moving, 350ms of silence =
    // the drop → nearest anchor persisted → strip lands on that anchor's
    // panel rect. Same _anchorSpotsFor oracle as the pill drag.
    expect(src).toContain("win.on('move',");
    expect(src).toContain('_showAnchorOverlay(display,b)');
    expect(src).toContain('setPillAnchor(store,{h:best.h,v:best.v})');
    expect(src).toContain('constto=_panelBoundsFromPill(store)');
    expect(src).toContain('state._stripSnapApplying');
    expect(windowManagerSrc).toMatch(/strip snapped to anchor/);
    // The drop lands the INSTANT the button comes up (uiohook mouseup; the
    // move-silence debounce is only the no-hook fallback), and the strip
    // GLIDES onto the anchor instead of teleporting after a dead wait —
    // "it sits still, then snaps" was the field report.
    expect(src).toContain("uIOhook.on('mouseup',_stripDrop);_stripHookArmed=true");
    expect(src).toContain('_stripGlide=setInterval(');
    // The fallback's fuse depends on who catches the release: with the hook
    // armed, 400ms of held mid-drag stillness used to fire the snap WHILE THE
    // BUTTON WAS STILL DOWN, gliding the strip out from under the live native
    // drag session (the "wonky/jittery" strip drag). Hook armed → long safety
    // net; no hook → the debounce IS the release detector, tight 400ms.
    expect(src).toContain('_stripDragTimer=setTimeout(_stripDrop,_stripHookArmed?1500:400)');
  });

  it('the nearest-anchor metric is reachability-corrected (top corners detect the strip)', () => {
    // Distance is measured to where THIS window would REST at the anchor (its
    // target top-left for its own size), never to the bare anchor point. The
    // point metric could not detect the 472-tall strip at the TOP corners:
    // macOS hard-stops a window below the menu bar, so the panel's centre
    // could never get closer than ~236px to a top corner point and
    // right-middle always won — "it doesn't even get detected". Bottom
    // corners only worked because macOS lets a window push off-screen
    // downward.
    const fn = squeeze(stripComments(fnSource(windowManagerSrc, '_anchorSpotsFor')));
    expect(fn).toContain('consttx=wa.x+fx*Math.max(0,wa.width-b.width);');
    expect(fn).toContain('constty=wa.y+fy*Math.max(0,wa.height-b.height);');
    expect(fn).toContain('constd=(tx-b.x)**2+(ty-b.y)**2;');
    // The old centre-to-point distance is GONE — reintroducing it silently
    // re-breaks exactly the top corners.
    expect(fn).not.toContain('(spot.px-cx)');
  });

  // ── USER-SCALABLE STRIP ────────────────────────────────────────────────────
  //
  // The panel used to be one hardcoded 430x470 in three places. It is now the
  // design size × a user scale, and the ONE thing that must never drift is that
  // all three read the same function — a site left on the constant snaps a
  // scaled strip back to 430x470 the moment that path runs (the morph settle
  // was exactly such a path).
  it('the panel size has ONE source, and the design constants are not read directly', () => {
    const wm = stripComments(windowManagerSrc);
    // The third parameter lets a live drag size the panel WITHOUT first
    // writing the scale to the store — electron-store writes to disk on every
    // set, and the drag used to do two of those per tick.
    expect(wm).toMatch(/function _panelSize\(store, display, scaleOverride\)/);
    // Every consumer goes through _panelSize…
    for (const fn of ['_restoreExpandedChrome', '_stripRestingBounds', '_panelBoundsFromPill']) {
      expect(squeeze(stripComments(fnSource(windowManagerSrc, fn))), `${fn} must read _panelSize`)
        .toContain('_panelSize(');
    }
    // …and PANEL_W/PANEL_H survive ONLY as the design constants inside it.
    const direct = wm.split('\n')
      .filter((l) => /\bPANEL_[WH]\b/.test(l))
      .filter((l) => !/^const PANEL_[WH] =/.test(l.trim()))
      .filter((l) => !/PANEL_[WH] \* (scale|STRIP_SCALE_MIN)/.test(l));
    expect(direct, `PANEL_W/H read outside _panelSize:\n${direct.join('\n')}`).toEqual([]);
    // The scale is clamped, so a hand-edited store value cannot produce a
    // 10x window that covers the screen and cannot be closed.
    expect(wm).toMatch(/const STRIP_SCALE_MIN = /);
    expect(wm).toMatch(/const STRIP_SCALE_MAX = /);
    expect(squeeze(stripComments(fnSource(windowManagerSrc, '_clampScale'))))
      .toContain('Math.min(STRIP_SCALE_MAX,Math.max(STRIP_SCALE_MIN,n))');
    // …and capped to the display, so 140% on a small laptop still opens onscreen.
    expect(squeeze(stripComments(fnSource(windowManagerSrc, '_panelSize')))).toContain('wa.width-32');
  });

  it('a live rescale holds the anchored edge and never fights a morph', () => {
    // The geometry lives in _applyScaleRect now: setStripScale only names a
    // destination, the follower draws each step toward it.
    expect(squeeze(stripComments(fnSource(windowManagerSrc, 'setStripScale'))))
      .toContain('if(state.stripMorphing)returns;');
    const fn = squeeze(stripComments(fnSource(windowManagerSrc, '_applyScaleRect')));
    // Growing a bottom-anchored strip must extend it UPWARD, not push it off
    // the screen — the same invariant the morph keeps. anchorFrac decides
    // which edge is nailed down.
    expect(fn).toContain('anchorFrac(_pillAnchor())');
    // ONE ANCHOR FOR THE WHOLE GESTURE. Deriving the position from the LIVE
    // bounds every tick made the geometry hysteretic: near an edge the
    // work-area clamp bit, the window landed somewhere the anchor did not ask
    // for, and the next tick read THAT as its base. The anchor point walked
    // across the screen as you dragged and the return trip did not retrace.
    expect(fn).toContain('x=Math.round(_scaleAnchor.x-w*fx)');
    expect(fn).toContain('y=Math.round(_scaleAnchor.y-h*fy)');
    expect(fn).not.toContain('x=Math.round(b.x+(b.width-w)*fx)');
    // The clamp must not feed back into the anchor, or the drift is back.
    const clampAt = fn.indexOf('x=Math.max(wa.x');
    expect(clampAt).toBeGreaterThan(-1);
    expect(fn.slice(clampAt)).not.toContain('_scaleAnchor.x=');
    expect(fn.slice(clampAt)).not.toContain('_scaleAnchor={');
    // min/max are pinned to the OLD size by _restoreExpandedChrome; without
    // relaxing them setBounds is clamped straight back.
    expect(fn).toContain('win.setMinimumSize(1,1);win.setMaximumSize(0,0);');
    // …ONCE per gesture, not either side of every setBounds. Three native size
    // calls per tick instead of one, and each is another chance for the
    // compositor to present a surface laid out for a size the window no longer
    // is — which is the torn frame with the right-hand column missing.
    expect(fn).toContain('if(_scaleRelaxed!==win)');
    expect(fn).not.toContain('win.setMinimumSize(w,h);win.setMaximumSize(w,h);');
    // The clamp is re-pinned at rest instead.
    const endFn = squeeze(stripComments(fnSource(windowManagerSrc, '_endScaleGesture')));
    expect(endFn).toContain('relaxed.setMinimumSize(b.width,b.height)');
    expect(endFn).toContain('relaxed.setMaximumSize(b.width,b.height)');
    // A collapsed strip has nothing to resize — preview OPENS it, because a
    // size slider you cannot see the effect of is the request backwards. That
    // decision stays with setStripScale, which is the one that hears the ask.
    const outer = squeeze(stripComments(fnSource(windowManagerSrc, 'setStripScale')));
    expect(outer).toContain('wantsPreview');
    expect(outer).toContain('expandStrip(store,');
  });

  it('the size slider is wired end to end, and fires live', () => {
    // `commit` rides along so the gesture can end on the slider's `change`
    // rather than on a 260ms idle timer — the settle then lands when you let
    // go, not a beat after you have already stopped moving.
    expect(read('preload.js')).toMatch(/setStripScale: \(scale, preview, commit\) => ipcRenderer\.invoke\("strip:set-scale"/);
    expect(read('ipc', 'settings.js')).toMatch(/ipcMain\.handle\("strip:set-scale"/);
    expect(read('ipc', 'settings.js')).toMatch(/windowManager\.setStripScale\(store, scale, \{ preview: !!preview, commit: !!commit \}\)/);
    // step="1", not "5". A coarse tick is a ~20px jump, so every step across
    // the range exposed a visible band of stale surface before the renderer
    // caught up. The track is in POSITION units now (0 = smallest, 100 =
    // largest) — see strip-scale-units.test.js.
    expect(read('overlay.html')).toMatch(/id="qmStripScale"[^>]*min="0"[^>]*max="100"[^>]*step="1"/);
    const s = read('src', 'overlay', 'settings.js');
    // LIVE means the `input` event, not `change` — `change` fires once, on
    // release, which is not a preview.
    expect(s).toMatch(/slider\.addEventListener\('input'/);
    // ONE-WAY WHILE DRAGGING. The invoke is a promise round trip and the
    // coalescer waits on it, so the send rate was capped by latency rather
    // than by the frame rate. A live tick needs nothing back — the clamp range
    // and the slider range are the same numbers.
    expect(s).toMatch(/window\.electronAPI\.setStripScaleLive\(value\)/);
    expect(s).toMatch(/scaleLive\(scale\)/);
    // …but the FIRST tick still round-trips, because `preview` asks main to
    // open a collapsed strip. Only once per drag.
    expect(s).toMatch(/setStripScale\(scale, true\)/);
    expect(s).toMatch(/if \(!opened\) \{/);
    // COALESCED, NOT DROPPED. `if (inFlight) return` does not defer a value,
    // it destroys it — most of a fast drag was discarded and the panel
    // arrived in bursts, one per completed round trip.
    expect(s).toMatch(/_coalescedSlider\(/);
    expect(s).not.toMatch(/if \(inFlight\) return;/);
  });

  it('a live tick is one-way, end to end', () => {
    expect(read('preload.js')).toMatch(/setStripScaleLive: \(scale\) => ipcRenderer\.send\("strip:set-scale-live"/);
    const st = read('ipc', 'settings.js');
    // `on`, not `handle` — there is no reply to wait on.
    expect(st).toMatch(/ipcMain\.on\("strip:set-scale-live"/);
    // …and coalesced on main's side too, so a backlog cannot replay stale
    // resizes after the user has stopped moving.
    expect(st).toMatch(/_livePending = scale;/);
    expect(st).toMatch(/if \(_liveScheduled\) return;/);
    // The commit still round-trips: that is where the clamped value comes from.
    expect(st).toMatch(/ipcMain\.handle\("strip:set-scale"/);
  });

  it('resolves the display once per gesture, not once per tick', () => {
    const fn = squeeze(stripComments(fnSource(windowManagerSrc, '_applyScaleRect')));
    expect(fn).toContain('if(!_scaleDisplay)');
    expect(fn).toContain('constdisplay=_scaleDisplay;');
  });

  it('the strip does NOT carry its own copy of the size control', () => {
    // It used to, on the reasoning that this was the better place for it: the
    // thing being resized is the window the slider sits in. That is exactly
    // what makes it the worse place — the row travels as the panel grows, so
    // the thumb slides out from under the cursor holding it. At 140% that row
    // is somewhere it is not at 80%. No amount of smoothing fixes a target
    // that moves while you aim at it.
    expect(read('mini-strip.html')).not.toMatch(/id="setStripScale"/);
    const sp = read('src', 'strip', 'settings-panel.js');
    expect(sp).not.toMatch(/setStripScale/);
    expect(sp).not.toMatch(/getElementById\('stripScaleVal'\)/);
    // …and the bridge goes with it rather than lingering as dead surface.
    const pre = read('preload-strip.js');
    expect(pre).not.toMatch(/setStripScale|getStripScale/);
    // The overlay's copy — which resizes a DIFFERENT window and holds still
    // while it does — is now the only one.
    expect(read('overlay.html')).toMatch(/id="qmStripScale"/);
  });

  it('a live strip drag runs NO per-move disk writes, clamps, or redundant overlay evals', () => {
    const src = squeeze(stripComments(windowManagerSrc));
    // On macOS 'moved' is an ALIAS of 'move', so the clamp+persist handler ran
    // per move event for the whole drag: store.set (a synchronous JSON write
    // to DISK) at ~60Hz, plus a workArea clamp whose setPosition fought the
    // native app-region drag at the screen edges. Skipped for the drag and the
    // snap glide; the position persists ONCE at the drop.
    const movedAt = src.indexOf("win.on('moved',");
    const moved = src.slice(movedAt, src.indexOf("win.on('move',", movedAt));
    // `_budLifting` joins the same guard: the notification bud glides the strip
    // up to make room for a capsule below it and puts it straight back, so
    // persisting those frames would walk the strip up the screen one
    // notification at a time. See ipc/notifyBud.js.
    // `_dockFollowing` too: following the macOS Dock slides the open strip up
    // and down (windowManager _followDock) — that is not a user move to clamp
    // or persist either.
    expect(moved).toContain('if(_stripDragLive||state._stripSnapApplying||state._budLifting||state._dockFollowing)return;');
    const drop = stripComments(windowManagerSrc);
    const glideEnd = drop.slice(drop.indexOf('_stripGlide = setInterval'), drop.indexOf('strip snapped to anchor'));
    expect(squeeze(glideEnd)).toContain("store.set('stripPosition',{x:to.x,y:to.y})");
    // The hot-slot highlight is change-guarded — executeJavaScript per move
    // event was a compile+eval round trip into the overlay renderer at 60Hz
    // for a value that changes a handful of times per drag.
    const hot = squeeze(stripComments(fnSource(windowManagerSrc, '_hotAnchorOverlay')));
    expect(hot).toContain('if(state._anchorHotLast===i)return;');
    // …and resets when a grid shows/hides, so the first highlight always paints.
    expect(squeeze(stripComments(fnSource(windowManagerSrc, '_showAnchorOverlay')))).toContain('state._anchorHotLast=null');
    expect(squeeze(stripComments(fnSource(windowManagerSrc, '_hideAnchorOverlay')))).toContain('state._anchorHotLast=null');
  });

  it('floating-btn swallows the post-drag click in the CAPTURE phase', () => {
    // Releasing the drag over a pill button must not trigger it. Capture phase,
    // so the swallow runs before any button's own handler.
    const i = floatSq.indexOf("document.addEventListener('click'");
    expect(i, 'no capture click handler found').toBeGreaterThan(-1);
    const handler = floatSq.slice(i, i + 300);
    expect(handler).toContain('if(!_dragHandedOff)return;');
    expect(handler).toContain('e.stopPropagation()');
    expect(handler).toMatch(/\},true\)/);
  });

  it('floating-btn maps onPillAnchor to the qm-anch-* body classes', () => {
    expect(floatSq).toContain('window.floatAPI.onPillAnchor(');
    expect(floatSq).toContain('qm-anch-h-${h}');
    expect(floatSq).toContain('qm-anch-v-${v}');
    // The stale classes are removed first — two h- or two v- classes at once
    // would double-apply the per-anchor CSS flips.
    expect(floatSq).toMatch(/classList\.remove\('qm-anch-h-left'/);
  });

  it('surface-morph.css pins the layer via --qm-pin-tx and rides --qm-lift-x', () => {
    expect(morphCss).toMatch(/--qm-pin-tx/);
    expect(morphCss).toMatch(/--qm-lift-x/);
    // The per-anchor overrides re-pin the layer without touching the transform
    // rule (all eight anchors share it via the vars).
    const rules = cssRules(morphCss);
    expect(rules.some((r) => r.selector.includes('qm-anch-h-left') && /--qm-pin-tx/.test(r.body))).toBe(true);
    expect(rules.some((r) => r.selector.includes('qm-anch-v-top') && /--qm-pin-ty/.test(r.body))).toBe(true);
    // The old scalar is gone from the stylesheet AND its setter.
    expect(morphCss).not.toMatch(/--qm-stage-lift/);
    expect(stripHandlersSrc).not.toMatch(/--qm-stage-lift/);
  });

  it('the resting sliver has NO ambient indicator — it is silent when silent', () => {
    // The Aurora beacon (a drifting blue/teal/violet current, picked from the
    // beacon gallery) was removed by request: at rest the pill should be a
    // quiet line against the screen edge, not a light show. Nothing may paint
    // an always-on animation into the collapsed sliver again without a
    // deliberate decision — this pin is where that argument gets had.
    expect(read('mini-strip.html')).not.toMatch(/bar-beacon|barBeacon/);
    expect(collapsedPillCss).not.toMatch(/bar-beacon|qm-aurora/);
  });

  it('collapsed-pill.css flips #collapsedView for a top anchor', () => {
    const rule = cssRules(collapsedPillCss)
      .find((r) => r.selector === 'body.qm-anch-v-top #collapsedView');
    expect(rule, 'body.qm-anch-v-top #collapsedView rule not found').toBeTruthy();
    expect(squeeze(rule.body)).toContain('align-items:flex-start');
    expect(squeeze(rule.body)).toContain('padding-top:8px');
    expect(squeeze(rule.body)).toContain('padding-bottom:0');
  });

  // ── The anchor GRID overlay + the second release signal + the vertical pill ──

  it('the drag shows the anchor grid and lights the slot the drop would choose', () => {
    const fn = squeeze(stripComments(fnSource(windowManagerSrc, 'startPillDrag')));
    expect(fn).toContain('_showAnchorOverlay(');
    // The highlight and the snap share ONE oracle (_anchorSpotsFor), so what
    // the grid lights and where the drop lands can never disagree.
    expect(fn).toContain('_anchorSpotsFor(overlayDisplay,win.getBounds())');
    expect(fn).toContain('_hotAnchorOverlay(nearest)');
    const snap = squeeze(stripComments(fnSource(windowManagerSrc, '_snapPillToNearestAnchor')));
    expect(snap).toContain('_nearestAnchorTo(display,b)');
    // …and the chips are the pill's own capsule at each spot — shapeForRung,
    // not hand-drawn rectangles.
    const show = squeeze(stripComments(fnSource(windowManagerSrc, '_showAnchorOverlay')));
    expect(show).toContain("shapeForRung('pill'");
    // The overlay window is pure presentation: click-through, never focusable.
    const ensure = squeeze(stripComments(fnSource(windowManagerSrc, '_ensureAnchorOverlay')));
    expect(ensure).toContain('setIgnoreMouseEvents(true)');
    expect(ensure).toContain('focusable:false');
    expect(ensure).toContain("loadFile(path.join(__dirname,'..','anchor-overlay.html'))");
  });

  it('the overlay page exists and exposes the two hooks main drives', () => {
    const html = read('anchor-overlay.html');
    expect(html).toMatch(/__qmSlots/);
    expect(html).toMatch(/__qmHot/);
    expect(html).toMatch(/\.slot\.hot/);
  });

  it('state signals on glass — dictation/processing are bare acrylic, command is blue light', () => {
    // The mode rules in collapsed-pill.css carry (0,3,0) !important box-shadows
    // (2px solid rings) that outranked the one-surface cascade — the black
    // plate behind the waveform and "Polishing…". On glass: dictation and
    // processing declare NO ground of their own — they wear the slider's shade
    // like every rung (the waveform/spinner ARE the state signal) — and command
    // is a translucent blue wash + rim + glow — light in the glass, no fill.
    const css = read('css', 'surface-morph.css');
    const rules = cssRules(css);
    const dict = rules.find((r) => r.selector.includes('body.qm-glass .pill.state-listening'));
    expect(dict, 'glass dictation rule not found').toBeTruthy();
    // NO background declaration at all — this changed when the tint slider
    // learned to reach every rung. `transparent !important` here carried no
    // :not(.qm-expanded) gate and sat after the shade rule, so starting a
    // dictation with the panel open erased the user's shade until it ended.
    // It also defended nothing: the no-glass #0a0a0b fills carry no !important,
    // so the floor and the shade already beat them. The state's ground is now
    // whatever the slider says, same as every other rung; these rules only
    // kill the CHROME (the ringed plates).
    expect(squeeze(dict.body)).not.toContain('background:');
    expect(squeeze(dict.body)).toContain('box-shadow:none!important');
    const proc = rules.find((r) => r.selector === 'body.qm-glass .pill.state-processing');
    expect(proc, 'glass processing rule not found').toBeTruthy();
    expect(squeeze(proc.body)).not.toContain('background:');
    expect(squeeze(proc.body)).toContain('box-shadow:none!important');
    const cmd = rules.find((r) => r.selector.includes('.pill.mode-command.state-listening'));
    expect(cmd, 'glass command rule not found').toBeTruthy();
    // The blue is LIGHT only — no fill in front of the glass (strip-paint-stack
    // enforces that), and the rule is scoped out of the panel/morph like every
    // painting glass rule (backdrop-attach enforces that).
    expect(squeeze(cmd.body)).toContain('background:transparent!important');
    expect(squeeze(cmd.body)).toContain('inset000');   // the luminous rim
    expect(cmd.selector).toMatch(/:not\(\.qm-expanded\):not\(\.qm-morphing\)/);
    // …and the pill's images are fully inert (no drag/save/click target).
    expect(squeeze(read('css', 'collapsed-pill.css'))).toContain('#collapsedViewimg{pointer-events:none;}');
  });

  it('every drop is ONE glide — no fade branch, no footprint swap in the snap', () => {
    // Orientation is a ladder ease now (the square window never resizes), so
    // the snap has exactly one animation: the position glide. The retired
    // designs — the off-screen opacity fade and the size-swap block — must
    // stay retired; each was a patch over the footprint swap this replaces.
    const snap = squeeze(stripComments(fnSource(windowManagerSrc, '_snapPillToNearestAnchor')));
    expect(snap).toContain('constglide=setInterval(');
    expect(snap).not.toContain('setOpacity');
    expect(snap).not.toContain('orientationSwap');
    expect(snap).not.toContain('setBounds');   // the snap never resizes the window
  });

  it('the grid survives Spaces and display hops — one overlay window PER DISPLAY', () => {
    // The single-window design moved one overlay across monitors with a live
    // hide → setBounds(other display) → show; cross-DPI setBounds on Windows
    // and hide/show coalescing on macOS both broke it — "the grid shows on
    // monitor 1 but not on monitor 2, and back and forth doesn't work". Now:
    // a Map(displayId → window), each created ON its display and never moved.
    const ensure = squeeze(stripComments(fnSource(windowManagerSrc, '_ensureAnchorOverlay')));
    expect(ensure).toContain('state.anchorOverlays=newMap()');
    expect(ensure).toContain('state.anchorOverlays.get(d.id)');
    // Position and size in the CONSTRUCTOR — the window is born on its monitor.
    expect(ensure).toContain('x:wa.x,y:wa.y,width:wa.width,height:wa.height,');
    const show = squeeze(stripComments(fnSource(windowManagerSrc, '_showAnchorOverlay')));
    expect(show).toContain('_ensureAnchorOverlay(display)');
    expect(show).toContain('state._anchorOverlayActive=w');
    // The hop hides every OTHER display's overlay — no lingering grid behind.
    expect(show).toContain('other!==w&&!other.isDestroyed()&&other.isVisible()');
    // Spaces: the all-workspaces flag is re-asserted around the show…
    expect(show).toContain('setVisibleOnAllWorkspaces(true,{visibleOnFullScreen:true,skipTransformProcessType:true})');
    // …and ALWAYS AFTER setAlwaysOnTop, never before-only: setAlwaysOnTop
    // resets NSWindow.collectionBehavior (drops fullScreenAuxiliary), so a
    // show ending on it can't join a fullscreen app's Space — "over a
    // fullscreen app I don't get the snapping points". The undo must be last.
    expect(show.lastIndexOf('setAlwaysOnTop')).toBeLessThan(show.lastIndexOf('setVisibleOnAllWorkspaces'));
    const ensure2 = squeeze(stripComments(fnSource(windowManagerSrc, '_ensureAnchorOverlay')));
    expect(ensure2.lastIndexOf('setAlwaysOnTop')).toBeLessThan(ensure2.lastIndexOf('setVisibleOnAllWorkspaces'));
    // Displays coming and going keep the map honest.
    const hook = squeeze(stripComments(fnSource(windowManagerSrc, '_hookAnchorOverlayDisplayEvents')));
    expect(hook).toContain("screen.on('display-added'");
    expect(hook).toContain("screen.on('display-removed'");
    expect(hook).toContain('state.anchorOverlays.delete(d.id)');
    // The open-strip drag re-shows the grid when ITS window hops monitors too
    // (shown once at drag start, it used to stay stranded on display 1).
    const src = squeeze(stripComments(windowManagerSrc));
    expect(src).toContain('elseif(display.id!==_stripDragDisplayId)');
  });

  it('a manual drop chooses a spot, never a screen: the pill follows the mouse', () => {
    // 2026-08-19 to 2026-11-05 a drop pinned its monitor and the tracker's
    // hop stood down for good ("It remains where I left it. It doesn't follow
    // me when I move to another screen"). pill-follows-cursor.test.js drives
    // the real drag and tracker on two screens.
    const src = squeeze(stripComments(windowManagerSrc));
    expect(src).not.toContain("store.set('pillDisplayId'");
    expect(src).not.toContain('pillDisplayPinned');
    expect(src).toContain('if(collapsed&&screen.getAllDisplays().length>1)');
    expect(src).toContain("store.delete('pillDisplayId')");
  });

  it('the click-flood is dead — the pill paints no black/blue plate, ever', () => {
    // animateFill flooded the capsule's interior with #0a0a0b / #1d4ed8 via a
    // CHILD element, invisible to every probe of the capsule's own paint. It
    // survived four fixes because it was none of them. Both layers pinned:
    const fb = squeeze(stripComments(read('floating-btn.js')));
    expect(fb, 'animateFill must not paint').not.toContain("pillFill.style.background=fillColor");
    expect(fb).not.toContain("'#1d4ed8'");
    const css = squeeze(read('css', 'collapsed-pill.css'));
    expect(css, 'the .pill-fill kill-switch').toContain('.pill-fill{');
    expect(css).toMatch(/\.pill-fill\{[^}]*display:none!important/);
  });

  it("the strip header's app-region drag is dead while collapsed", () => {
    // The strip layer stays mounted (opacity 0) inside the collapsed window,
    // and Chromium's app-region hit-test IGNORES invisibility — so the header's
    // phantom drag handle sat exactly under the pill at the TOP anchors and
    // invoked the OS-native window drag: no grid, no snap, free placement
    // (field log: the window at 591,413 with zero drag-start receipts).
    const hdr = readFileSync(path.join(DESKTOP, 'css', 'strip', '03-header.css'), 'utf8');
    expect(squeeze(hdr.replace(/\/\*[\s\S]*?\*\//g, '')))
      .toContain('body:not(.qm-expanded).strip-header{-webkit-app-region:no-drag!important;}');
  });

  it('no native HTML5 drag can steal the gesture — the app-icon image drag bug', () => {
    // The centre app icon is an <img>; -webkit-user-drag does NOT inherit from
    // .pill, so its native image-drag swallowed the mousemove stream and the
    // 6px hand-off never fired: no grid, no snap, a free move. Three layers:
    expect(floatSq).toContain("document.addEventListener('dragstart',(e)=>e.preventDefault(),true)");
    const pillCss = squeeze(read('css', 'collapsed-pill.css'));
    expect(pillCss).toContain('#collapsedViewimg,#collapsedViewbutton,#collapsedView.app-icon-wrap{-webkit-user-drag:none;}');
    expect(read('mini-strip.html')).toMatch(/id="appIconImg"[^>]*draggable="false"/);
  });

  it('a resting collapsed pill off its anchor is re-homed — the anchor is an invariant', () => {
    // Whatever path parks the window off-anchor (a bypassed hand-off, a failed
    // snap, an OS restore), the tracker repairs it within a tick. Every
    // legitimate collapsed placement goes through pillPositionFor, so a >2px
    // divergence is by definition a bug being repaired.
    const src = squeeze(stripComments(windowManagerSrc));
    expect(src).toContain('constwant=pillPositionFor(_pillDisplay(),cur.width)');
    expect(src).toContain('reason=off-anchor-rehome');
  });

  it('the grid can never lose the race or linger — pre-created, hide-cancelled, drag-guarded', () => {
    // Pre-created at boot: created lazily on the first drag it lost the race —
    // a sub-500ms drag ended before the window loaded, so no grid appeared
    // ("sometimes I can just freely move it").
    const boot = squeeze(stripComments(fnSource(windowManagerSrc, 'createPillWindow')));
    expect(boot).toContain('for(constdofscreen.getAllDisplays())_ensureAnchorOverlay(d)');
    // A show cancels the previous drop's pending fade-out hide, or that timer
    // fires into the NEXT drag and blanks its grid mid-move…
    const show = squeeze(stripComments(fnSource(windowManagerSrc, '_showAnchorOverlay')));
    expect(show).toContain('clearTimeout(state._anchorOverlayHideTimer)');
    // …and a push deferred behind did-finish-load must not outlive its drag.
    // Asserted as INTENT, not as an exact character sequence: the guard now
    // logs why it bailed before returning, and pinning the spelling made a
    // diagnostic line read as a regression.
    expect(show).toMatch(/if\(!state\.pillDragging\)\{?[^}]*return;/);
    const hide = squeeze(stripComments(fnSource(windowManagerSrc, '_hideAnchorOverlay')));
    expect(hide).toContain('state._anchorOverlayHideTimer=setTimeout');
  });

  it('dictation/command stay HORIZONTAL at a vertical anchor — only the bar rotates', () => {
    // A side dock is vertical only while ASLEEP. The moment it does anything —
    // hover, dictate, run a command — it opens out of the edge as the normal
    // horizontal capsule, so the waveform and its two buttons sit where they do
    // at every other anchor and the muscle memory transfers.
    const rules = cssRules(morphCss);
    for (const sel of ['body.qm-vertical .surface.is-dictation', 'body.qm-vertical .surface.is-command']) {
      expect(rules.find((r) => r.selector === sel), `${sel} must NOT exist`).toBeFalsy();
    }
    // …so the listening region keeps its row layout and an unrotated waveform.
    const pillCss = read('css', 'collapsed-pill.css');
    expect(squeeze(pillCss)).not.toContain('body.qm-vertical#regionListening{flex-direction:column');
    expect(squeeze(pillCss)).not.toContain('transform:rotate(90deg)');
    // The RESTING bar is the one thing that still stands on end.
    const vbar = rules.find((r) => r.selector === 'body.qm-vertical .surface.is-bar');
    expect(vbar, 'the resting bar must still rotate').toBeTruthy();
  });

  // ── THE ORIENTATION-FLIP CUT ───────────────────────────────────────────────
  //
  // At a side-centre anchor the geometry rungs stand on end while the text
  // rungs (busy/processing/notify) stay horizontal. The .50s ladder ease
  // between the two tweens BOTH axes — 46x150 dictation → ~330x46 processing —
  // dragging the box through a giant rounded square that radius 999 paints as
  // a circle-ish blob, with the glass capsule and OS window chasing it out of
  // phase (field video: "Transcribing…" floating inside a huge ring). Unlike
  // shapes cut, they don't morph: surface-state adds .qm-cut for exactly that
  // one swap and removes it two frames later.
  //
  // NOT a revival of the retired qm-nosnap flip below — that suppressed the
  // SAME rung re-orienting when the anchor moved (which now eases on the
  // square window); this suppresses a RUNG CHANGE that crosses orientations
  // at a fixed vertical anchor.
  it('the cut reaches the GLASS — the renderer\'s verdict rides the rung report', () => {
    // Main's own flip test is a geometric proxy (both axes > 8px) and the
    // vertical dock's bar⇄pill slips through it: height moves ~6px, so the DOM
    // cut in one frame while the mask eased for 500ms — a wide slab of acrylic
    // sweeping behind an already-landed capsule, which the slider's shade made
    // visible as "2 things animating". One side owns the semantics; the other
    // obeys the report.
    const ss = read('surface-state.js');
    expect(ss).toMatch(/_cutNext = true;/);
    expect(ss).toMatch(/const cut = _cutNext; _cutNext = false;/);
    expect(ss).toMatch(/reportRung\?\.\(cur, w, h, false, rungMs, cut, mode\)/);
    expect(read('preload-strip.js')).toMatch(/cut: !!cut/);
    const wm = read('lib', 'windowManager.js');
    expect(wm).toMatch(/const _rendererCut = !!\(state\.pillRung && state\.pillRung\.cut\);/);
    expect(wm, 'a renderer cut forbids the ease').toMatch(/&& !_flip && !_rendererCut/);
  });

  it('a vertical↔horizontal RUNG change snaps (.qm-cut), same-orientation changes keep the ladder', () => {
    const ss = read('surface-state.js');
    // The vertical set must mirror surfaceGeometry.VERTICAL_RUNGS exactly —
    // this is a classic script and cannot import it, so the test is the link.
    expect(read('lib', 'surfaceGeometry.js')).toMatch(/VERTICAL_RUNGS = Object\.freeze\(\['bar'\]\)/);
    // The cut is TALL ⇄ WIDE, NOT vertical ⇄ horizontal. `bar` is in neither
    // set: bar→pill flips orientation but keeps the height (7x46 → 132x46), so
    // it is a pure width ease — the side dock's signature motion — and cutting
    // it would throw that away.
    expect(squeeze(ss)).toContain('constTALL={dictation:1,command:1}');
    expect(squeeze(ss)).toContain('constWIDE={pill:1,processing:1,busy:1,notify:1}');
    // The flip fires only at a vertical anchor, only when the set is crossed…
    expect(squeeze(ss)).toContain("constvertNow=document.body.classList.contains('qm-vertical')");
    expect(squeeze(ss)).toContain('constflip=vertNow&&((TALL[cur]&&WIDE[next])||(WIDE[cur]&&TALL[next]))');
    // …adds the class BEFORE the size-class swap (or the tween starts first)…
    expect(ss.indexOf("classList.add('qm-cut')"), 'cut must precede the size-class swap')
      .toBeLessThan(ss.indexOf('Swap exactly one size class'));
    // …and self-removes so the very next change animates again.
    expect(squeeze(ss)).toContain("surface.classList.remove('qm-cut')");
    // The CSS side: beats every transition, including the notify rung's own.
    expect(squeeze(morphCss)).toContain('.surface.qm-cut,.surface.qm-cut*{transition:none!important;}');
  });

  it('a turn enters busy WITHOUT visiting the resting bar, and the surface knows it', () => {
    // setTurnActive existed for exactly this and was NEVER CALLED (the same
    // dead-export disease naturalWidth had): turnActive stayed false forever,
    // so every command turn dropped through idle — processing → bar → busy,
    // two orientation cuts 3ms apart with a sliver flash between (the field
    // log's triple rung report, "sometimes it jitters"). The command branch
    // now hands processing straight to the busy narration and marks the turn.
    const fb = read('floating-btn.js');
    const cmd = fb.slice(fb.indexOf('window.floatAPI.startCommandStream({'), fb.indexOf('window.floatAPI.sendTranscript('));
    expect(cmd).toMatch(/setTurnActive\(true\)/);
    expect(cmd).toMatch(/setPillStatus\(\{ phase: 'thinking', label: 'Thinking…' \}\)/);
    expect(cmd, 'the command path must NOT fall through to returnToIdle').toMatch(/return;\s*\}\s*$/);
    // …and every path back to idle releases the surface FIRST, or the
    // bar→busy reroute would bounce the pill into busy forever. (Comments
    // stripped: the rationale comment names setState(S.IDLE) too.)
    const rti = stripComments(fb.slice(fb.indexOf('function returnToIdle()')));
    expect(rti.indexOf('setTurnActive(false)')).toBeGreaterThan(-1);
    expect(rti.indexOf('setTurnActive(false)')).toBeLessThan(rti.indexOf('setState(S.IDLE)'));
  });

  it('a restarted glass ease starts where the mask actually IS, not at the old target', () => {
    // Phase labels land well inside the 500ms ease (observed 9ms apart);
    // restarting from the previous TARGET teleported the mask to the end of
    // ease A the instant ease B began — the "sometimes" one-frame glass jump
    // beside a smoothly-retargeting CSS box.
    const glass = stripComments(fnSource(windowManagerSrc, '_setCollapsedGlass'));
    const sq = squeeze(glass);
    expect(sq).toContain('const_ga=state._glassAnim;');
    expect(sq).toContain('if(_canEase&&_ga&&_nowMs-_ga.t0<_ga.ms){');
    expect(sq).toContain('_from=_ladderAt(_ga.a,_ga.b,u);');
    // Both ease engines start from the interpolated shape; a snap clears it.
    expect(sq).toContain('_ladderStep(win,_from,shape,_rungMs)');
    expect(sq).toContain('_ladderFrames(_from,shape)');
    // The stored animation records the duration ACTUALLY used, or a restart
    // mid-flight would interpolate against the wrong clock and teleport.
    expect(sq).toContain("state._glassAnim=_canEase?{a:_from,b:shape,t0:_nowMs,ms:_rungMs}:null;");
    // And that duration is the rung's own when it declared one — the toast
    // eases its box over 384ms, so a 500ms mask under it is a second object.
    expect(sq).toContain('const_rungMs=(()=>{');
    expect(sq).toContain('constm=rr&&Number.isFinite(rr.ms)?Math.round(rr.ms):0;');
    expect(sq, 'bounded, so a bad number cannot freeze or snap the mask')
      .toContain('returnm>=80&&m<=2000?m:LADDER_MS;');
  });

  it('the GLASS mirrors the cut, and the measured rungs have a floor', () => {
    // Half a cut is a DOUBLE LAYER. The box snapped (.qm-cut above) while
    // _setCollapsedGlass still eased the mask over the 520ms ladder — so the
    // acrylic drifted through the giant-square blob beside an already-landed
    // "Transcribing…" capsule (the second field video). The glass derives the
    // SAME rule from geometry: a shape change whose orientation flips
    // (w<h differs) snaps instead of easing — only vertical↔horizontal rung
    // changes flip it, so the two cuts always fire together.
    const wm = read('lib', 'windowManager.js');
    const glassFn = wm.slice(wm.indexOf('function _setCollapsedGlass'), wm.indexOf('const _matLogged') > 0 ? wm.indexOf('const _matLogged') : wm.indexOf('function _applyCollapsedGlass'));
    expect(squeeze(glassFn)).toContain('const_flip=_prev&&((_prev.w<_prev.h)!==(shape.w<shape.h))&&Math.abs(_prev.w-shape.w)>8&&Math.abs(_prev.h-shape.h)>8');
    expect(squeeze(glassFn)).toContain('const_canEase=_prev&&!boundsOverride&&!_flip');
    // And the box can never ENTER busy at max-content-of-nothing: the bar→busy
    // reroute lands ~500ms before the first phase label, so the box was 2px
    // wide while the glass sat at the ladder's fallback — reported [2,46] in
    // the field log. The floor is the fallback itself (surfaceGeometry.RUNGS.busy
    // = 132, the open pill's one size), and naturalWidth() measures WITH it applied, so the inline pin
    // inherits it for free. (Processing is no longer measured — it is a fixed
    // 132px rung now — so it carries a declared width instead of this floor.)
    expect(squeeze(morphCss)).toContain('.surface.is-busy{min-width:132px;}');
    expect(squeeze(morphCss)).toContain('.surface.is-processing{width:132px;height:46px;');
  });

  it('the drag has THREE independent release signals — uiohook, renderer mouseup, fuse', () => {
    const fn = squeeze(stripComments(fnSource(windowManagerSrc, 'startPillDrag')));
    expect(fn).toContain("uIOhook.on('mouseup',stopDrag)");
    expect(fn).toContain('state._pillDragStop=stopDrag');
    expect(fn).toContain('fuse=setTimeout(stopDrag,10000)');
    // The renderer's own mouseup reaches stopDrag via endPillDrag…
    expect(squeeze(stripComments(windowManagerSrc))).toContain('functionendPillDrag()');
    expect(squeeze(stripComments(pillIpcSrc))).toContain("ipcMain.on(\"pill-drag-end\"");
    expect(preloadStripSrc).toMatch(/pillDragEnd:.*ipcRenderer\.send\(\s*["']pill-drag-end["']/);
    // …and floating-btn sends it exactly when a hand-off is live.
    expect(floatSq).toContain('window.floatAPI.pillDragEnd()');
  });

  it('the side-centre anchors stand the pill on end — window, CSS, and class agree', () => {
    // Main: the collapsed window is ONE SQUARE at every anchor — the oriented
    // 300x130/130x300 footprint swap was the unfixable cross-process seam
    // behind every orientation-jitter report, so it no longer exists.
    const sz = squeeze(stripComments(fnSource(windowManagerSrc, '_pillWinSize')));
    expect(sz).toContain('return{w:PILL_W,h:PILL_W}');
    expect(sz).not.toContain('anchorOrientation');
    // Renderer: the ladder's vertical twins mirror shapeForRung's rotation.
    const rules = cssRules(morphCss);
    const vbar = rules.find((r) => r.selector === 'body.qm-vertical .surface.is-bar');
    expect(vbar, 'vertical bar rule not found').toBeTruthy();
    expect(squeeze(vbar.body)).toContain('width:11px');
    expect(squeeze(vbar.body)).toContain('height:52px');
    // …and NO vertical twin for the hovered pill: it is horizontal at every
    // anchor (three controls to read and hit in a row), so the surface rests as
    // a 7x46 sliver and OPENS sideways out of the edge — a pure width ease,
    // same height, no orientation cut. Mirrors VERTICAL_RUNGS dropping 'pill'.
    expect(rules.find((r) => r.selector === 'body.qm-vertical .surface.is-pill'),
      'the hovered pill must NOT have a vertical twin').toBeFalsy();
    // The idle region keeps its row layout there for the same reason.
    expect(squeeze(collapsedPillCss)).not.toContain('body.qm-vertical#regionIdle{flex-direction:column');
    // …and floating-btn derives qm-vertical from the SAME rule as the geometry
    // (v middle + h left/right), so the class and shapeForRung cannot disagree.
    expect(floatSq).toContain("constisVertical=v==='middle'&&(h==='left'||h==='right')");
    expect(floatSq).toContain("b.classList.toggle('qm-vertical',isVertical)");
    // Orientation EASES on the ladder now (the square window never resizes) —
    // the atomic qm-nosnap flip is retired with the footprint swap it hid.
    expect(floatSq).not.toContain("if(wasVertical!==isVertical)");
    const nosnap = squeeze(read('css', 'surface-morph.css'));
    expect(nosnap).toContain('body.qm-nosnap.pill,');
    expect(nosnap).toContain('body.qm-nosnap#collapsedView*{transition:none!important;}');
    // The hover zone stands on end with the pill.
    const zone = squeeze(stripComments(fnSource(windowManagerSrc, '_anchorZone')));
    expect(zone).toContain("anchorOrientation(_pillAnchor())==='vertical'");
  });
});
