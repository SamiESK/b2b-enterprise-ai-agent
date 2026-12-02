import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const read = (...p) => readFileSync(path.join(DESKTOP, ...p), 'utf8');

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '\n')
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, '$1');
}

const squeeze = (s) => s.replace(/\s+/g, '');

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

  it('_surfaceRect delegates placement to shapeForRung with the live anchor', () => {
    expect(surfaceRectSrc).toMatch(/shapeForRung\(/);
    expect(surfaceRectSrc).toMatch(/_pillAnchor\(\)/);
    expect(squeeze(surfaceRectSrc)).toMatch(/\{w:r\.w,h:r\.h,anchor:_pillAnchor\(\)\}/);
    expect(squeeze(surfaceRectSrc)).not.toMatch(/\(p\.width-w\)\/2/);
    expect(squeeze(surfaceRectSrc)).not.toMatch(/p\.height-pad-h/);
  });

  it('the renderer reports its rung and main stores it', () => {
    expect(read('surface-state.js')).toMatch(/reportRung/);
    expect(read('preload-strip.js')).toMatch(/reportRung:.*ipcRenderer\.send\(\s*["']pill-rung["']/);
    expect(read('ipc', 'pill.js')).toMatch(/ipcMain\.on\(\s*["']pill-rung["']/);
  });
});

describe('collapse rests on the BAR — no auto hover-pill two-step', () => {
  const src = squeeze(stripComments(windowManagerSrc));

  it('there is a single shared cursor-over-pill hit-test', () => {
    expect(windowManagerSrc).toMatch(/function\s+_cursorOverCollapsedPill\s*\(/);
    expect(src).toMatch(/overPill=_cursorOverCollapsedPill\(b\)/);
    expect(src, 'collapse must not re-roll its own wider hit-test')
      .not.toMatch(/_overPill=_cur\.x>=_px-_m/);
  });

  it('rests on the bar — or the listening rung when dictation is live', () => {
    expect(src).toMatch(/const_dictating=!!\(state\.pillListening\|\|state\.floatingPillRecording\|\|state\.stripMicRecording\)/);
    expect(src).toMatch(/_dictating\?\{rung:['"]dictation['"],\.\.\.surfaceGeometry\.RUNGS\.dictation\}:\{rung:['"]bar['"],\.\.\.surfaceGeometry\.RUNGS\.bar\}/);
    expect(src, 'collapse must not write a size down a third time')
      .not.toMatch(/\{rung:['"](?:bar|dictation)['"],w:\d/);
    expect(src, 'collapse must not pin the hover-pill rung')
      .not.toMatch(/rung:['"]pill['"],w:surfaceGeometry\.RUNGS\.pill\.w/);
  });

  it('collapse blocks the tracker from re-opening until the cursor leaves', () => {
    expect(src).toMatch(/state\.pillHoverBlockedUntilLeave=true/);
    expect(src).toMatch(/overPill&&state\.pillHoverBlockedUntilLeave/);
    expect(src).toMatch(/state\.pillHoverBlockedUntilLeave=false/);
  });

  it('the begin payload carries the resting rung to the renderer', () => {
    expect(src).toMatch(/restRung=expand\?undefined:\(state\.pillRung&&state\.pillRung\.rung\)/);
    expect(src, 'both payload branches must include it').toMatch(/w:pin\.width,h:pin\.height,restRung/);
  });

  it('the strip-view-mode channel carries the rung too — it fires last', () => {
    expect(src).toMatch(/strip-view-mode',\{mode:wantView,restRung\}/);
    expect(squeeze(read('preload-strip.js')))
      .toMatch(/onViewMode:\(cb\)=>ipcRenderer\.on\("strip-view-mode",\(_,data\)=>cb\(data\)\)/);
    const ipc = squeeze(read('src', 'strip', 'ipc-handlers.js'));
    expect(ipc).toMatch(/onViewMode\(\(data\)=>\{/);
    expect(ipc).toMatch(/restRung=\(data&&typeofdata===['"]object['"]\)\?data\.restRung:undefined/);
    expect(ipc).toMatch(/_setViewMode\(mode,restRung\)/);
  });

  it('holds the listening waveform until the box lands, then fades it in', () => {
    const css = squeeze(collapsedPillCss);
    expect(css).toContain('body.qm-morphing#pill>#regionListening.visible{opacity:0;transition:none;}');
    expect(css).toMatch(/body:not\(\.qm-morphing\)#pill>#regionListening\.visible\{opacity:1;transition:opacity0\.16s/);
  });

  it('the renderer lands content on that rung instead of a hardcoded bar', () => {
    const sm = read('src', 'strip', 'state-machine.js');
    expect(sm).toMatch(/setViewMode\s*\(\s*mode\s*,\s*restRung\s*\)/);
    expect(squeeze(sm)).toMatch(/COLLAPSE_RUNGS=\{pill:['"]pill['"],dictation:['"]dictation['"],command:['"]command['"]\}/);
    expect(squeeze(sm)).toMatch(/rung=mode===['"]expanded['"]\?['"]panel['"]:\(COLLAPSE_RUNGS\[restRung\]\|\|['"]bar['"]\)/);
    expect(squeeze(read('src', 'strip', 'ipc-handlers.js')))
      .toMatch(/_setViewMode=\(mode,restRung\)=>/);
  });
});

describe('_barRect — the 8px pad that keeps the pill hand-off pixel-identical', () => {
  const body = fnSource(windowManagerSrc, '_barRect');
  const geometrySrc = read('lib', 'surfaceGeometry.js');

  it('delegates the anchored placement to shapeForRung with the live anchor', () => {
    expect(body).toMatch(/_fullPillRect\(\)/);
    expect(squeeze(body)).toContain("surfaceGeometry.shapeForRung('bar',p,{anchor:_pillAnchor()})");
    expect(squeeze(body)).not.toContain('(p.width-w)/2');
    expect(squeeze(body)).not.toMatch(/p\.height-pad-h/);
    expect(body).not.toMatch(/\bpad\s*=\s*\d/);
  });

  it('the pad lives in surfaceGeometry as COLLAPSED_PAD = 8 (not 0, not dropped)', () => {
    expect(geometrySrc).toMatch(/COLLAPSED_PAD\s*=\s*8\b/);
    expect(geometrySrc).not.toMatch(/COLLAPSED_PAD\s*=\s*0\b/);
    expect(squeeze(stripComments(geometrySrc))).toContain('o.pad:COLLAPSED_PAD');
  });

  it('the bar rung is still the resting sliver', () => {
    expect(squeeze(stripComments(geometrySrc))).toMatch(/bar:\{w:52,h:11\}/);
  });

  it('the pad matches the CSS it mirrors — #collapsedView padding-bottom: 8px', () => {
    const rule = cssRules(collapsedPillCss).find((r) => r.selector === '#collapsedView');
    expect(rule, '#collapsedView rule not found in collapsed-pill.css').toBeTruthy();
    expect(squeeze(rule.body)).toContain('padding-bottom:8px');
  });
});

describe('_pin (strip ipc-handlers) — pins SIZE only, never position', () => {
  const pinSrc = fnSource(stripHandlersSrc, '_pin');
  const unpinSrc = fnSource(stripHandlersSrc, '_unpin');
  const tokensCssSrc = read('css', 'strip', '01-tokens.css');
  const headerCssSrc = read('css', 'strip', '03-header.css');
  const resultCssSrc = read('css', 'strip', '05-result.css');

  const writtenProps = (src) => new Set([
    ...[...src.matchAll(/setProperty\(\s*['"]([\w-]+)['"]/g)].map((m) => m[1]),
    ...[...src.matchAll(/\.style\.([\w-]+)\s*=/g)].map((m) => m[1]),
    ...[...src.matchAll(/\.style\.cssText/g)].map(() => 'cssText'),
  ]);

  it('writes exactly the size, the frozen vw basis and the CSS-fallback vars', () => {
    expect(writtenProps(pinSrc)).toEqual(
      new Set(['width', 'height', '--qm-vwb', '--qm-panel-w', '--qm-panel-h']),
    );
  });

  it('_unpin releases the frozen vw basis', () => {
    expect(unpinSrc).toMatch(/removeProperty\(\s*['"]--qm-vwb['"]\s*\)/);
  });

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

  it('a declarative CSS fallback pins the layer from the same custom properties', () => {
    const layerRules = cssRules(morphCss)
      .filter((r) => r.selector.includes('qm-morphing') && /\.strip|\.layer|#strip/.test(r.selector));
    const pinRule = layerRules.find((r) => /width\s*:\s*var\(--qm-panel-w/.test(r.body));
    expect(pinRule, 'no CSS fallback pin keyed on --qm-panel-w').toBeTruthy();
    expect(pinRule.body).toMatch(/height\s*:\s*var\(--qm-panel-h/);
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

describe("'strip-glass' — always sent through _sendWhenLoaded", () => {
  const src = stripComments(windowManagerSrc);

  it('has no bare webContents.send of strip-glass anywhere', () => {
    expect(src).not.toMatch(/webContents\s*\.\s*send\(\s*['"`]strip-glass/);
    expect(src).not.toMatch(/\.send\(\s*['"`]strip-glass/);
  });

  it('every strip-glass emission is a _sendWhenLoaded call', () => {
    const hits = [...src.matchAll(/['"`]strip-glass['"`]/g)];
    expect(hits.length).toBeGreaterThanOrEqual(2);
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

describe('glass boot-pull reconcile — mirrors the strip:get-view-mode pattern', () => {
  it('main exposes an authoritative strip:get-glass handler over its own state', () => {
    expect(stripIpcSrc).toMatch(/ipcMain\.handle\(\s*["']strip:get-glass["']/);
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
    expect(squeeze(pull[0])).toMatch(/_applyGlassFlag\(!!on,'pull'\)/);
    const stripped = stripComments(stripHandlersSrc);
    const applier = stripped.slice(stripped.indexOf('function _applyGlassFlag'));
    expect(squeeze(applier)).toMatch(
      /classList\.toggle\(['"]qm-glass['"],|classList\.add\(['"]qm-glass['"]\)/,
    );
    expect(squeeze(applier)).toMatch(/classList\.toggle\(['"]qm-glass['"],!!on\)/);
    expect(applier).toMatch(/getComputedStyle\(el\)\.backgroundColor/);
    expect(applier, 'warn, so the forwarder passes it without a tag allowlist')
      .toMatch(/console\.warn/);
    expect(pull[0]).toMatch(/\.catch\(/);
  });

  it('main keeps state.stripGlass in sync with what it pushes (the pull must not lie)', () => {
    const src = stripComments(windowManagerSrc);
    expect(src).toMatch(/state\.stripGlass\s*=\s*true/);
    expect(src).toMatch(/state\.stripGlass\s*=\s*false/);
    const on = src.indexOf('state.stripGlass = true');
    expect(squeeze(src.slice(on, on + 200))).toContain("_sendWhenLoaded(win,'strip-glass',true)");
  });

  it('the view-mode reconcile it mirrors is still intact (all three legs)', () => {
    expect(stripIpcSrc).toMatch(/ipcMain\.handle\(\s*["']strip:get-view-mode["']/);
    expect(preloadStripSrc).toMatch(/getViewMode:\s*\(\)\s*=>\s*ipcRenderer\.invoke\(\s*["']strip:get-view-mode["']\s*\)/);
    expect(stripHandlersSrc).toMatch(/stripAPI\.getViewMode\?\.\(\)/);
  });
});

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
    const ladder = cssRules(morphCss).filter(
      (r) => /\.surface\.is-(bar|pill)/.test(r.selector) && !r.selector.includes('qm-winmorph'),
    );
    expect(ladder.some((r) => squeeze(r.body).includes('border-radius:999px'))).toBe(true);
  });
});

describe('Mercury in the renderer — WAAPI off main\'s key frames', () => {
  const src = stripComments(stripHandlersSrc);
  const startSrc = fnSource(stripHandlersSrc, '_mercStart');

  it('the key frames go to the GLASS; the DOM animates opacity only', () => {
    expect(startSrc, 'the clip must not animate — that is main-thread work').not.toMatch(/surface\.animate\(/);
    expect(startSrc).toMatch(/surface\.style\.clipPath =/);
    expect(startSrc).toMatch(/layer\.animate\(/);
    expect(src).not.toMatch(/insertRule|createElement\(['"]style['"]\)|@keyframes/);
  });

  it('ONE SOURCE OF TRUTH — every number comes off the payload', () => {
    expect(startSrc).toMatch(/d\.frames/);
    expect(startSrc).toMatch(/d\.fade/);
    expect(startSrc).toMatch(/d\.stage/);
    expect(startSrc).toMatch(/duration: ms/);
    expect(startSrc).not.toMatch(/620|380|cubic-bezier|2\.4|1\.04|0\.44|0\.78/);
  });

  it('never applies the curve TWICE — the fade\'s effect easing is linear', () => {
    expect((startSrc.match(/easing: 'linear'/g) || []).length).toBe(1);
    expect(squeeze(startSrc)).toContain('constease=f.easing||d.easing');
    expect(squeeze(startSrc)).toContain('if(ease)kf.easing=ease');
  });

  it('the content fade is OPACITY ONLY — the glass carries the shape', () => {
    const fade = startSrc.slice(startSrc.indexOf('_mercFade = layer.animate'), startSrc.indexOf('_mercStop(); return false;'));
    expect(fade).not.toMatch(/transform:/);
    expect(fade).not.toMatch(/scale\(/);
    expect(squeeze(fade)).toContain('opacity:f.opacity');
    expect(squeeze(startSrc)).not.toContain('_mercFade.startTime=_mercShape.startTime');
  });

  it('animates clip-path, not width/height — zero layout per frame', () => {
    expect(startSrc).toMatch(/clipPath:/);
    expect(startSrc).not.toMatch(/\bwidth:\s|\bheight:\s/);
    const inset = src.slice(src.indexOf('const _inset ='), src.indexOf('const _mercStart'));
    expect(squeeze(inset)).toContain('sw-f.x-f.w');
    expect(squeeze(inset)).toContain('sh-f.y-f.h');
    expect(inset).toMatch(/round \$\{f\.radius\}px/);
  });

  it('reads the live clip BEFORE cancelling — the interrupt must not snap', () => {
    const live = fnSource(stripHandlersSrc, '_liveClip');
    expect(live).toMatch(/getComputedStyle/);
    expect(live).toMatch(/clipPath/);
    const begin = src.slice(src.indexOf("if (phase === 'begin')"), src.indexOf("else if (phase === 'end')"));
    expect(begin.indexOf('_liveClip()')).toBeGreaterThan(-1);
    expect(begin.indexOf('_liveClip()')).toBeLessThan(begin.indexOf('_mercStart('));
    expect(squeeze(startSrc)).toContain('if(live)clip[0]=');
  });

  it('sets EXACTLY ONE of qm-mercury / qm-winmorph', () => {
    expect(squeeze(src)).toContain("classList.toggle('qm-mercury',mercury)");
    expect(squeeze(src)).toContain("classList.toggle('qm-winmorph',!mercury)");
    expect(squeeze(src)).toMatch(/d\.engine==='mercury'&&_mercStart\(d,live/);
  });

  it('releases the clip on end AND on the dropped-message backstop', () => {
    const release = fnSource(stripHandlersSrc, '_mercRelease');
    expect(release).toMatch(/_mercStop\(\)/);
    expect(release).toMatch(/classList\.remove\('qm-mercury'\)/);
    expect(fnSource(stripHandlersSrc, '_unpin')).toMatch(/_mercRelease\(\)/);
    const end = src.slice(src.indexOf("else if (phase === 'end')"));
    expect(end).toMatch(/_mercRelease\(\)/);
    expect(squeeze(end)).toContain("if(_wasMercury)b.classList.add('qm-native')");
    expect(squeeze(end), 'the native path must never re-enter the old engine\'s class')
      .not.toContain("b.classList.add('qm-winmorph')");
    expect(squeeze(src)).toContain('_morphSafety=setTimeout(_unpin,1200)');
  });

  it('the stage lift is a TRANSFORM, never an offset — 2D and signed now', () => {
    expect(startSrc).toMatch(/--qm-lift-x/);
    expect(startSrc).toMatch(/--qm-lift-y/);
    expect(squeeze(startSrc)).toContain('{x:0,y:-(d.lift||0)}');
    expect(stripHandlersSrc).not.toMatch(/--qm-stage-lift/);
    expect(morphCss).not.toMatch(/--qm-stage-lift/);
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
    expect(squeeze(surface.body)).toContain('transition:none');
    expect(surface.body).toMatch(/will-change\s*:\s*clip-path/);
  });

  it('NEVER puts !important on the content layer\'s opacity', () => {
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
    expect(squeeze(stripComments(stripHandlersSrc))).toContain("classList.add('qm-morphing')");
  });
});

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
    for (const [label, s] of [['expandStrip', expandSrc], ['collapseStrip', collapseSrc]]) {
      for (const owned of ['_mercuryFor(', '_supersedeMercury(', '_startMercuryStage(',
        '_mercuryPayload(', '_runMercury(', '_tweenWindowBounds(', 'state.stripMorphing',
        "'strip-view-mode'"]) {
        expect(s, `${label} must not re-implement ${owned}`).not.toContain(owned);
      }
      expect(s, `${label} must not assign state.pillViewMode`).not.toMatch(/state\.pillViewMode\s*=[^=]/);
    }
    for (const owned of ['_mercuryFor(', '_supersedeMercury();', '_startMercuryStage(win, mercury)',
      '_mercuryPayload(mercury, mode', '_runMercury(win, mercury',
      'state.stripMorphing = true', "'strip-view-mode'"]) {
      expect(driver, `the driver must own ${owned}`).toContain(owned);
    }
  });

  it('BOTH directions log "(mercury)" from the same template', () => {
    expect(driver).toMatch(/\[winmgr\] \$\{mode\} start \(\$\{mercury \? 'mercury' : 'instant \(no native glass\)'\}\)/);
    expect(driver).toMatch(/\[winmgr\] \$\{mode\} settled \(\$\{engine\}\)/);
    expect(driver).toContain("_settled('mercury')");
    expect(driver).toContain("_settled('instant')");
    expect(src, 'no hardcoded engine name may survive in a settle log')
      .not.toMatch(/settled \((surface morph|window morph|mercury)\)/);
  });

  it('a Mercury morph issues exactly ONE setBounds, and it is the stage', () => {
    const head = driver.slice(0, driver.indexOf('const _settled'));
    const calls = head.match(/win\.setBounds\(/g) || [];
    expect(calls.length, 'the driver body may hold only the tween start').toBe(1);
    expect(squeeze(head)).toContain('elseif(expand){try{win.setBounds(from);}catch{}}');
    expect(squeeze(head)).toContain('if(mercury)_startMercuryStage(win,mercury);');
    const stage = fnSource(windowManagerSrc, '_startMercuryStage');
    expect((stage.match(/setBounds\(/g) || []).length).toBe(1);
    const beforeSettle = collapseSrc.slice(0, collapseSrc.indexOf('settle: (mercury)'));
    expect(beforeSettle).not.toMatch(/setBounds/);
  });

  it('the settle clears the morph flag LAST — so [strip-resize] cannot fire', () => {
    const settle = driver.slice(driver.indexOf('const _settled'));
    expect(settle.indexOf('h.settle(merc)')).toBeLessThan(settle.indexOf('MORPH_SETTLE_HOLD_MS'));
    expect(settle).toMatch(/setTimeout\(\(\) => \{ state\.stripMorphing = false; \}, MORPH_SETTLE_HOLD_MS\)/);
    expect(src).toMatch(/const MORPH_SETTLE_HOLD_MS = \d+/);
    const resize = windowManagerSrc.slice(windowManagerSrc.indexOf("win.on('resize'"));
    expect(squeeze(stripComments(resize.slice(0, 260)))).toContain('if(state.stripMorphing)return;');
    expect(resize.slice(0, 1600)).toMatch(/\[strip-resize\]/);
  });

  it("the 'end' message is sent only once the window has landed", () => {
    const settle = driver.slice(driver.indexOf('const _settled'));
    expect(settle.indexOf('h.settle(merc)'))
      .toBeLessThan(settle.indexOf("_sendWhenLoaded(win, 'surface-morph', { phase: 'end', mode })"));
  });

  it('the collapse settle forks on the ENGINE, not on process.platform', () => {
    const settle = collapseSrc.slice(collapseSrc.indexOf('settle: (mercury)'));
    expect(settle).toMatch(/if \(mercury\) \{/);
    expect(fnSource(windowManagerSrc, '_mercurySpec'))
      .toMatch(/if \(!backdrop\.isNativeShape\(win\)\) return (?:null|_bail\()/);
    expect(collapseSrc).not.toMatch(/process\.platform === 'win32' && backdrop/);
  });

  it('the old tween engine is DELETED — one animation, Mercury', () => {
    for (const gone of ['_tweenWindowBounds', '_frameMs', '_ease', 'MORPH_MS']) {
      expect(src, `${gone} must no longer appear — the tween engine is deleted`)
        .not.toMatch(new RegExp(gone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    expect(squeeze(driver)).toContain("else{try{win.setBounds(to);}catch{}_settled('instant');}");
    expect(morphCss).toMatch(/body\.qm-winmorph\.qm-morphing \.surface > \.strip\.layer \{[^}]*opacity: 1 !important/);
  });
});

describe('the renderer never mixes the two engines on one element', () => {
  const src = stripComments(stripHandlersSrc);
  const begin = src.slice(src.indexOf("if (phase === 'begin')"), src.indexOf("} else if (phase === 'end')"));
  const end = src.slice(src.indexOf("} else if (phase === 'end')"));

  it('qm-winmorph is never applied on the Mercury path', () => {
    const hits = [...src.matchAll(/classList\.(add|toggle)\('qm-winmorph'[^)]*\)/g)].map((m) => m[0]);
    expect(hits.length, 'qm-winmorph is written in more places than expected').toBe(1);
    expect(squeeze(hits[0])).toBe("classList.toggle('qm-winmorph',!mercury)");
    expect(squeeze(end)).toContain("if(_wasMercury)b.classList.add('qm-native')");
    expect(squeeze(begin)).toContain("b.classList.remove('qm-native')");
    expect(squeeze(end)).toContain("b.classList.remove('qm-native')");
  });

  it('a failed _mercStart cannot leave a live forwards-filled clip underneath', () => {
    expect(squeeze(begin)).toContain('if(!mercury)_mercRelease();');
    expect(begin.indexOf('if (!mercury) _mercRelease();'))
      .toBeLessThan(begin.indexOf("classList.toggle('qm-winmorph'"));
  });

  it('morph mode comes off BEFORE the animations are cancelled', () => {
    expect(end.indexOf("b.classList.remove('qm-morphing')"))
      .toBeLessThan(end.indexOf('_mercRelease()'));
    expect(end.indexOf("b.classList.add('qm-nosnap')"))
      .toBeLessThan(end.indexOf("b.classList.remove('qm-morphing')"));
  });

  it('no renderer entry point can resize the window mid-morph', () => {
    const fadeSrc = stripComments(read('src', 'strip', 'fade.js'));
    const adjust = fnSource(read('src', 'strip', 'fade.js'), 'adjustHeight');
    expect(squeeze(adjust)).toContain("classList.contains('qm-morphing')");
    expect(adjust.indexOf('qm-morphing')).toBeLessThan(adjust.indexOf('setHeight'));
    expect(fadeSrc).toMatch(/stripAPI\.setHeight/);
    const ipcNoComments = stripComments(stripIpcSrc);
    expect(ipcNoComments).toMatch(/ipcMain\.on\(\s*["']strip:set-height["']/);
    const setHeightHandler =
      /ipcMain\.on\(\s*["']strip:set-height["']\s*,\s*\([^)]*\)\s*=>\s*\{([\s\S]*?)\}\s*\)/
        .exec(ipcNoComments);
    expect(setHeightHandler, 'strip:set-height handler not found').toBeTruthy();
    const body = setHeightHandler[1];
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
    const supp = mercRules.find((r) => /\.surface:not\(\.is-panel\)/.test(r.selector));
    expect(supp, 'the Mercury chrome suppression must cover every collapsed rung').toBeTruthy();
    expect(supp.selector).toContain('qm-morphing');
    expect(squeeze(supp.body)).toContain('background:transparent!important');
    expect(squeeze(supp.body)).toContain('border-color:transparent!important');
    expect(squeeze(supp.body)).toContain('box-shadow:none!important');
    expect(squeeze(supp.body)).toContain('opacity:1!important');
    const fallback = cssRules(morphCss).find(
      (r) => r.selector.includes('qm-winmorph') && r.selector.includes('.surface.is-bar'),
    );
    expect(fallback, 'the qm-winmorph .is-bar suppression must survive untouched').toBeTruthy();
  });
});

describe('the pill anchor — drag to snap', () => {
  const src = squeeze(stripComments(windowManagerSrc));
  const floatingBtnSrc = read('floating-btn.js');
  const floatSq = squeeze(stripComments(floatingBtnSrc));
  const pillIpcSrc = read('ipc', 'pill.js');

  it('windowManager grows the three anchor functions', () => {
    expect(windowManagerSrc).toMatch(/function\s+setPillAnchor\s*\(/);
    expect(windowManagerSrc).toMatch(/function\s+startPillDrag\s*\(/);
    expect(windowManagerSrc).toMatch(/function\s+_snapPillToNearestAnchor\s*\(/);
    expect(src).toMatch(/setPillAnchor,/);
    expect(src).toMatch(/startPillDrag,/);
    expect(src).toContain('_snapPillToNearestAnchor(store,win)');
  });

  it('the pill tracker skips while a drag owns the window position', () => {
    expect(src).toContain('if(state.pillDragging)return;');
  });

  it('pillPositionFor is anchor-aware — no hardcoded bottom edge', () => {
    const fn = fnSource(windowManagerSrc, 'pillPositionFor');
    expect(fn).toMatch(/anchorFrac/);
    expect(fn).toMatch(/_pillAnchor\(\)/);
    expect(fn).toMatch(/_pillWinSize\(\)/);
    expect(squeeze(fn)).toContain('fx*(dw-winW)');
    expect(squeeze(fn)).toContain('fy*(dh-s.h)');
    expect(squeeze(fn)).not.toContain('dy+dh-PILL_H');
  });

  it('createPillWindow loads the saved anchor before the first placement', () => {
    const fn = fnSource(windowManagerSrc, 'createPillWindow');
    const sq = squeeze(fn);
    expect(sq).toContain("store.get('pillAnchor')");
    expect(sq.indexOf("store.get('pillAnchor')"))
      .toBeLessThan(sq.indexOf('pillPositionFor(display)'));
    expect(sq).toContain('"pill-anchor",_pillAnchor()');
  });

  it('the morph payload lift defaults to the OBJECT form', () => {
    expect(src).toContain('lift:spec.stage.lift||{x:0,y:0}');
  });

  it('_panelBoundsFromPill places the panel by the BAR\'s anchor point', () => {
    const fn = fnSource(windowManagerSrc, '_panelBoundsFromPill');
    expect(fn).toMatch(/_barRect\(\)/);
    expect(fn).toMatch(/anchorFrac/);
    expect(squeeze(fn)).toContain('ax-fx*w');
    expect(squeeze(fn)).toContain('ay-fy*h');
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
    expect(floatSq).toMatch(/document\.addEventListener\('mousedown',\(e\)=>\{if\(e\.button!==0\)return;if\(stripOpen\)return;_dragArm=/);
    expect(floatSq, 'the arm must be capture-phase').toMatch(/_dragArm=\{x:e\.screenX,y:e\.screenY\};\},true\)/);
    expect(floatSq).toContain('dx*dx+dy*dy<36');
    expect(floatSq).toContain('window.floatAPI.pillDragStart()');
  });

  it('dragging the OPEN strip shows the same grid and re-anchors on drop', () => {
    const src = squeeze(stripComments(windowManagerSrc));
    expect(src).toContain("win.on('move',");
    expect(src).toContain('_showAnchorOverlay(display,b)');
    expect(src).toContain('setPillAnchor(store,{h:best.h,v:best.v})');
    expect(src).toContain('constto=_panelBoundsFromPill(store)');
    expect(src).toContain('state._stripSnapApplying');
    expect(windowManagerSrc).toMatch(/strip snapped to anchor/);
    expect(src).toContain("uIOhook.on('mouseup',_stripDrop);_stripHookArmed=true");
    expect(src).toContain('_stripGlide=setInterval(');
    expect(src).toContain('_stripDragTimer=setTimeout(_stripDrop,_stripHookArmed?1500:400)');
  });

  it('the nearest-anchor metric is reachability-corrected (top corners detect the strip)', () => {
    const fn = squeeze(stripComments(fnSource(windowManagerSrc, '_anchorSpotsFor')));
    expect(fn).toContain('consttx=wa.x+fx*Math.max(0,wa.width-b.width);');
    expect(fn).toContain('constty=wa.y+fy*Math.max(0,wa.height-b.height);');
    expect(fn).toContain('constd=(tx-b.x)**2+(ty-b.y)**2;');
    expect(fn).not.toContain('(spot.px-cx)');
  });

  it('the panel size has ONE source, and the design constants are not read directly', () => {
    const wm = stripComments(windowManagerSrc);
    expect(wm).toMatch(/function _panelSize\(store, display, scaleOverride\)/);
    for (const fn of ['_restoreExpandedChrome', '_stripRestingBounds', '_panelBoundsFromPill']) {
      expect(squeeze(stripComments(fnSource(windowManagerSrc, fn))), `${fn} must read _panelSize`)
        .toContain('_panelSize(');
    }
    const direct = wm.split('\n')
      .filter((l) => /\bPANEL_[WH]\b/.test(l))
      .filter((l) => !/^const PANEL_[WH] =/.test(l.trim()))
      .filter((l) => !/PANEL_[WH] \* (scale|STRIP_SCALE_MIN)/.test(l));
    expect(direct, `PANEL_W/H read outside _panelSize:\n${direct.join('\n')}`).toEqual([]);
    expect(wm).toMatch(/const STRIP_SCALE_MIN = /);
    expect(wm).toMatch(/const STRIP_SCALE_MAX = /);
    expect(squeeze(stripComments(fnSource(windowManagerSrc, '_clampScale'))))
      .toContain('Math.min(STRIP_SCALE_MAX,Math.max(STRIP_SCALE_MIN,n))');
    expect(squeeze(stripComments(fnSource(windowManagerSrc, '_panelSize')))).toContain('wa.width-32');
  });

  it('a live rescale holds the anchored edge and never fights a morph', () => {
    expect(squeeze(stripComments(fnSource(windowManagerSrc, 'setStripScale'))))
      .toContain('if(state.stripMorphing)returns;');
    const fn = squeeze(stripComments(fnSource(windowManagerSrc, '_applyScaleRect')));
    expect(fn).toContain('anchorFrac(_pillAnchor())');
    expect(fn).toContain('x=Math.round(_scaleAnchor.x-w*fx)');
    expect(fn).toContain('y=Math.round(_scaleAnchor.y-h*fy)');
    expect(fn).not.toContain('x=Math.round(b.x+(b.width-w)*fx)');
    const clampAt = fn.indexOf('x=Math.max(wa.x');
    expect(clampAt).toBeGreaterThan(-1);
    expect(fn.slice(clampAt)).not.toContain('_scaleAnchor.x=');
    expect(fn.slice(clampAt)).not.toContain('_scaleAnchor={');
    expect(fn).toContain('win.setMinimumSize(1,1);win.setMaximumSize(0,0);');
    expect(fn).toContain('if(_scaleRelaxed!==win)');
    expect(fn).not.toContain('win.setMinimumSize(w,h);win.setMaximumSize(w,h);');
    const endFn = squeeze(stripComments(fnSource(windowManagerSrc, '_endScaleGesture')));
    expect(endFn).toContain('relaxed.setMinimumSize(b.width,b.height)');
    expect(endFn).toContain('relaxed.setMaximumSize(b.width,b.height)');
    const outer = squeeze(stripComments(fnSource(windowManagerSrc, 'setStripScale')));
    expect(outer).toContain('wantsPreview');
    expect(outer).toContain('expandStrip(store,');
  });

  it('the size slider is wired end to end, and fires live', () => {
    expect(read('preload.js')).toMatch(/setStripScale: \(scale, preview, commit\) => ipcRenderer\.invoke\("strip:set-scale"/);
    expect(read('ipc', 'settings.js')).toMatch(/ipcMain\.handle\("strip:set-scale"/);
    expect(read('ipc', 'settings.js')).toMatch(/windowManager\.setStripScale\(store, scale, \{ preview: !!preview, commit: !!commit \}\)/);
    expect(read('overlay.html')).toMatch(/id="qmStripScale"[^>]*min="0"[^>]*max="100"[^>]*step="1"/);
    const s = read('src', 'overlay', 'settings.js');
    expect(s).toMatch(/slider\.addEventListener\('input'/);
    expect(s).toMatch(/window\.electronAPI\.setStripScaleLive\(value\)/);
    expect(s).toMatch(/scaleLive\(scale\)/);
    expect(s).toMatch(/setStripScale\(scale, true\)/);
    expect(s).toMatch(/if \(!opened\) \{/);
    expect(s).toMatch(/_coalescedSlider\(/);
    expect(s).not.toMatch(/if \(inFlight\) return;/);
  });

  it('a live tick is one-way, end to end', () => {
    expect(read('preload.js')).toMatch(/setStripScaleLive: \(scale\) => ipcRenderer\.send\("strip:set-scale-live"/);
    const st = read('ipc', 'settings.js');
    expect(st).toMatch(/ipcMain\.on\("strip:set-scale-live"/);
    expect(st).toMatch(/_livePending = scale;/);
    expect(st).toMatch(/if \(_liveScheduled\) return;/);
    expect(st).toMatch(/ipcMain\.handle\("strip:set-scale"/);
  });

  it('resolves the display once per gesture, not once per tick', () => {
    const fn = squeeze(stripComments(fnSource(windowManagerSrc, '_applyScaleRect')));
    expect(fn).toContain('if(!_scaleDisplay)');
    expect(fn).toContain('constdisplay=_scaleDisplay;');
  });

  it('the strip does NOT carry its own copy of the size control', () => {
    expect(read('mini-strip.html')).not.toMatch(/id="setStripScale"/);
    const sp = read('src', 'strip', 'settings-panel.js');
    expect(sp).not.toMatch(/setStripScale/);
    expect(sp).not.toMatch(/getElementById\('stripScaleVal'\)/);
    const pre = read('preload-strip.js');
    expect(pre).not.toMatch(/setStripScale|getStripScale/);
    expect(read('overlay.html')).toMatch(/id="qmStripScale"/);
  });

  it('a live strip drag runs NO per-move disk writes, clamps, or redundant overlay evals', () => {
    const src = squeeze(stripComments(windowManagerSrc));
    const movedAt = src.indexOf("win.on('moved',");
    const moved = src.slice(movedAt, src.indexOf("win.on('move',", movedAt));
    expect(moved).toContain('if(_stripDragLive||state._stripSnapApplying||state._budLifting||state._dockFollowing)return;');
    const drop = stripComments(windowManagerSrc);
    const glideEnd = drop.slice(drop.indexOf('_stripGlide = setInterval'), drop.indexOf('strip snapped to anchor'));
    expect(squeeze(glideEnd)).toContain("store.set('stripPosition',{x:to.x,y:to.y})");
    const hot = squeeze(stripComments(fnSource(windowManagerSrc, '_hotAnchorOverlay')));
    expect(hot).toContain('if(state._anchorHotLast===i)return;');
    expect(squeeze(stripComments(fnSource(windowManagerSrc, '_showAnchorOverlay')))).toContain('state._anchorHotLast=null');
    expect(squeeze(stripComments(fnSource(windowManagerSrc, '_hideAnchorOverlay')))).toContain('state._anchorHotLast=null');
  });

  it('floating-btn swallows the post-drag click in the CAPTURE phase', () => {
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
    expect(floatSq).toMatch(/classList\.remove\('qm-anch-h-left'/);
  });

  it('surface-morph.css pins the layer via --qm-pin-tx and rides --qm-lift-x', () => {
    expect(morphCss).toMatch(/--qm-pin-tx/);
    expect(morphCss).toMatch(/--qm-lift-x/);
    const rules = cssRules(morphCss);
    expect(rules.some((r) => r.selector.includes('qm-anch-h-left') && /--qm-pin-tx/.test(r.body))).toBe(true);
    expect(rules.some((r) => r.selector.includes('qm-anch-v-top') && /--qm-pin-ty/.test(r.body))).toBe(true);
    expect(morphCss).not.toMatch(/--qm-stage-lift/);
    expect(stripHandlersSrc).not.toMatch(/--qm-stage-lift/);
  });

  it('the resting sliver has NO ambient indicator — it is silent when silent', () => {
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


  it('the drag shows the anchor grid and lights the slot the drop would choose', () => {
    const fn = squeeze(stripComments(fnSource(windowManagerSrc, 'startPillDrag')));
    expect(fn).toContain('_showAnchorOverlay(');
    expect(fn).toContain('_anchorSpotsFor(overlayDisplay,win.getBounds())');
    expect(fn).toContain('_hotAnchorOverlay(nearest)');
    const snap = squeeze(stripComments(fnSource(windowManagerSrc, '_snapPillToNearestAnchor')));
    expect(snap).toContain('_nearestAnchorTo(display,b)');
    const show = squeeze(stripComments(fnSource(windowManagerSrc, '_showAnchorOverlay')));
    expect(show).toContain("shapeForRung('pill'");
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
    const css = read('css', 'surface-morph.css');
    const rules = cssRules(css);
    const dict = rules.find((r) => r.selector.includes('body.qm-glass .pill.state-listening'));
    expect(dict, 'glass dictation rule not found').toBeTruthy();
    expect(squeeze(dict.body)).not.toContain('background:');
    expect(squeeze(dict.body)).toContain('box-shadow:none!important');
    const proc = rules.find((r) => r.selector === 'body.qm-glass .pill.state-processing');
    expect(proc, 'glass processing rule not found').toBeTruthy();
    expect(squeeze(proc.body)).not.toContain('background:');
    expect(squeeze(proc.body)).toContain('box-shadow:none!important');
    const cmd = rules.find((r) => r.selector.includes('.pill.mode-command.state-listening'));
    expect(cmd, 'glass command rule not found').toBeTruthy();
    expect(squeeze(cmd.body)).toContain('background:transparent!important');
    expect(squeeze(cmd.body)).toContain('inset000');
    expect(cmd.selector).toMatch(/:not\(\.qm-expanded\):not\(\.qm-morphing\)/);
    expect(squeeze(read('css', 'collapsed-pill.css'))).toContain('#collapsedViewimg{pointer-events:none;}');
  });

  it('every drop is ONE glide — no fade branch, no footprint swap in the snap', () => {
    const snap = squeeze(stripComments(fnSource(windowManagerSrc, '_snapPillToNearestAnchor')));
    expect(snap).toContain('constglide=setInterval(');
    expect(snap).not.toContain('setOpacity');
    expect(snap).not.toContain('orientationSwap');
    expect(snap).not.toContain('setBounds');
  });

  it('the grid survives Spaces and display hops — one overlay window PER DISPLAY', () => {
    const ensure = squeeze(stripComments(fnSource(windowManagerSrc, '_ensureAnchorOverlay')));
    expect(ensure).toContain('state.anchorOverlays=newMap()');
    expect(ensure).toContain('state.anchorOverlays.get(d.id)');
    expect(ensure).toContain('x:wa.x,y:wa.y,width:wa.width,height:wa.height,');
    const show = squeeze(stripComments(fnSource(windowManagerSrc, '_showAnchorOverlay')));
    expect(show).toContain('_ensureAnchorOverlay(display)');
    expect(show).toContain('state._anchorOverlayActive=w');
    expect(show).toContain('other!==w&&!other.isDestroyed()&&other.isVisible()');
    expect(show).toContain('setVisibleOnAllWorkspaces(true,{visibleOnFullScreen:true,skipTransformProcessType:true})');
    expect(show.lastIndexOf('setAlwaysOnTop')).toBeLessThan(show.lastIndexOf('setVisibleOnAllWorkspaces'));
    const ensure2 = squeeze(stripComments(fnSource(windowManagerSrc, '_ensureAnchorOverlay')));
    expect(ensure2.lastIndexOf('setAlwaysOnTop')).toBeLessThan(ensure2.lastIndexOf('setVisibleOnAllWorkspaces'));
    const hook = squeeze(stripComments(fnSource(windowManagerSrc, '_hookAnchorOverlayDisplayEvents')));
    expect(hook).toContain("screen.on('display-added'");
    expect(hook).toContain("screen.on('display-removed'");
    expect(hook).toContain('state.anchorOverlays.delete(d.id)');
    const src = squeeze(stripComments(windowManagerSrc));
    expect(src).toContain('elseif(display.id!==_stripDragDisplayId)');
  });

  it('a manual drop chooses a spot, never a screen: the pill follows the mouse', () => {
    const src = squeeze(stripComments(windowManagerSrc));
    expect(src).not.toContain("store.set('pillDisplayId'");
    expect(src).not.toContain('pillDisplayPinned');
    expect(src).toContain('if(collapsed&&screen.getAllDisplays().length>1)');
    expect(src).toContain("store.delete('pillDisplayId')");
  });

  it('the click-flood is dead — the pill paints no black/blue plate, ever', () => {
    const fb = squeeze(stripComments(read('floating-btn.js')));
    expect(fb, 'animateFill must not paint').not.toContain("pillFill.style.background=fillColor");
    expect(fb).not.toContain("'#1d4ed8'");
    const css = squeeze(read('css', 'collapsed-pill.css'));
    expect(css, 'the .pill-fill kill-switch').toContain('.pill-fill{');
    expect(css).toMatch(/\.pill-fill\{[^}]*display:none!important/);
  });

  it("the strip header's app-region drag is dead while collapsed", () => {
    const hdr = readFileSync(path.join(DESKTOP, 'css', 'strip', '03-header.css'), 'utf8');
    expect(squeeze(hdr.replace(/\/\*[\s\S]*?\*\//g, '')))
      .toContain('body:not(.qm-expanded).strip-header{-webkit-app-region:no-drag!important;}');
  });

  it('no native HTML5 drag can steal the gesture — the app-icon image drag bug', () => {
    expect(floatSq).toContain("document.addEventListener('dragstart',(e)=>e.preventDefault(),true)");
    const pillCss = squeeze(read('css', 'collapsed-pill.css'));
    expect(pillCss).toContain('#collapsedViewimg,#collapsedViewbutton,#collapsedView.app-icon-wrap{-webkit-user-drag:none;}');
    expect(read('mini-strip.html')).toMatch(/id="appIconImg"[^>]*draggable="false"/);
  });

  it('a resting collapsed pill off its anchor is re-homed — the anchor is an invariant', () => {
    const src = squeeze(stripComments(windowManagerSrc));
    expect(src).toContain('constwant=pillPositionFor(_pillDisplay(),cur.width)');
    expect(src).toContain('reason=off-anchor-rehome');
  });

  it('the grid can never lose the race or linger — pre-created, hide-cancelled, drag-guarded', () => {
    const boot = squeeze(stripComments(fnSource(windowManagerSrc, 'createPillWindow')));
    expect(boot).toContain('for(constdofscreen.getAllDisplays())_ensureAnchorOverlay(d)');
    const show = squeeze(stripComments(fnSource(windowManagerSrc, '_showAnchorOverlay')));
    expect(show).toContain('clearTimeout(state._anchorOverlayHideTimer)');
    expect(show).toMatch(/if\(!state\.pillDragging\)\{?[^}]*return;/);
    const hide = squeeze(stripComments(fnSource(windowManagerSrc, '_hideAnchorOverlay')));
    expect(hide).toContain('state._anchorOverlayHideTimer=setTimeout');
  });

  it('dictation/command stay HORIZONTAL at a vertical anchor — only the bar rotates', () => {
    const rules = cssRules(morphCss);
    for (const sel of ['body.qm-vertical .surface.is-dictation', 'body.qm-vertical .surface.is-command']) {
      expect(rules.find((r) => r.selector === sel), `${sel} must NOT exist`).toBeFalsy();
    }
    const pillCss = read('css', 'collapsed-pill.css');
    expect(squeeze(pillCss)).not.toContain('body.qm-vertical#regionListening{flex-direction:column');
    expect(squeeze(pillCss)).not.toContain('transform:rotate(90deg)');
    const vbar = rules.find((r) => r.selector === 'body.qm-vertical .surface.is-bar');
    expect(vbar, 'the resting bar must still rotate').toBeTruthy();
  });

  it('the cut reaches the GLASS — the renderer\'s verdict rides the rung report', () => {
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
    expect(read('lib', 'surfaceGeometry.js')).toMatch(/VERTICAL_RUNGS = Object\.freeze\(\['bar'\]\)/);
    expect(squeeze(ss)).toContain('constTALL={dictation:1,command:1}');
    expect(squeeze(ss)).toContain('constWIDE={pill:1,processing:1,busy:1,notify:1}');
    expect(squeeze(ss)).toContain("constvertNow=document.body.classList.contains('qm-vertical')");
    expect(squeeze(ss)).toContain('constflip=vertNow&&((TALL[cur]&&WIDE[next])||(WIDE[cur]&&TALL[next]))');
    expect(ss.indexOf("classList.add('qm-cut')"), 'cut must precede the size-class swap')
      .toBeLessThan(ss.indexOf('Object.values(SIZE_CLASS).forEach(c => surface.classList.remove(c));'));
    expect(squeeze(ss)).toContain("surface.classList.remove('qm-cut')");
    expect(squeeze(morphCss)).toContain('.surface.qm-cut,.surface.qm-cut*{transition:none!important;}');
  });

  it('a turn enters busy WITHOUT visiting the resting bar, and the surface knows it', () => {
    const fb = read('floating-btn.js');
    const cmd = fb.slice(fb.indexOf('window.floatAPI.startCommandStream({'), fb.indexOf('window.floatAPI.sendTranscript('));
    expect(cmd).toMatch(/setTurnActive\(true\)/);
    expect(cmd).toMatch(/setPillStatus\(\{ phase: 'thinking', label: 'Thinking…' \}\)/);
    expect(cmd, 'the command path must NOT fall through to returnToIdle').toMatch(/return;\s*\}\s*$/);
    const rti = stripComments(fb.slice(fb.indexOf('function returnToIdle()')));
    expect(rti.indexOf('setTurnActive(false)')).toBeGreaterThan(-1);
    expect(rti.indexOf('setTurnActive(false)')).toBeLessThan(rti.indexOf('setState(S.IDLE)'));
  });

  it('a restarted glass ease starts where the mask actually IS, not at the old target', () => {
    const glass = stripComments(fnSource(windowManagerSrc, '_setCollapsedGlass'));
    const sq = squeeze(glass);
    expect(sq).toContain('const_ga=state._glassAnim;');
    expect(sq).toContain('if(_canEase&&_ga&&_nowMs-_ga.t0<_ga.ms){');
    expect(sq).toContain('_from=_ladderAt(_ga.a,_ga.b,u);');
    expect(sq).toContain('_ladderStep(win,_from,shape,_rungMs)');
    expect(sq).toContain('_ladderFrames(_from,shape)');
    expect(sq).toContain("state._glassAnim=_canEase?{a:_from,b:shape,t0:_nowMs,ms:_rungMs}:null;");
    expect(sq).toContain('const_rungMs=(()=>{');
    expect(sq).toContain('constm=rr&&Number.isFinite(rr.ms)?Math.round(rr.ms):0;');
    expect(sq, 'bounded, so a bad number cannot freeze or snap the mask')
      .toContain('returnm>=80&&m<=2000?m:LADDER_MS;');
  });

  it('the GLASS mirrors the cut, and the measured rungs have a floor', () => {
    const wm = read('lib', 'windowManager.js');
    const glassFn = wm.slice(wm.indexOf('function _setCollapsedGlass'), wm.indexOf('const _matLogged') > 0 ? wm.indexOf('const _matLogged') : wm.indexOf('function _applyCollapsedGlass'));
    expect(squeeze(glassFn)).toContain('const_flip=_prev&&((_prev.w<_prev.h)!==(shape.w<shape.h))&&Math.abs(_prev.w-shape.w)>8&&Math.abs(_prev.h-shape.h)>8');
    expect(squeeze(glassFn)).toContain('const_canEase=_prev&&!boundsOverride&&!_flip');
    expect(squeeze(morphCss)).toContain('.surface.is-busy{min-width:132px;}');
    expect(squeeze(morphCss)).toContain('.surface.is-processing{width:132px;height:46px;');
  });

  it('the drag has THREE independent release signals — uiohook, renderer mouseup, fuse', () => {
    const fn = squeeze(stripComments(fnSource(windowManagerSrc, 'startPillDrag')));
    expect(fn).toContain("uIOhook.on('mouseup',stopDrag)");
    expect(fn).toContain('state._pillDragStop=stopDrag');
    expect(fn).toContain('fuse=setTimeout(stopDrag,10000)');
    expect(squeeze(stripComments(windowManagerSrc))).toContain('functionendPillDrag()');
    expect(squeeze(stripComments(pillIpcSrc))).toContain("ipcMain.on(\"pill-drag-end\"");
    expect(preloadStripSrc).toMatch(/pillDragEnd:.*ipcRenderer\.send\(\s*["']pill-drag-end["']/);
    expect(floatSq).toContain('window.floatAPI.pillDragEnd()');
  });

  it('the side-centre anchors stand the pill on end — window, CSS, and class agree', () => {
    const sz = squeeze(stripComments(fnSource(windowManagerSrc, '_pillWinSize')));
    expect(sz).toContain('return{w:PILL_W,h:PILL_W}');
    expect(sz).not.toContain('anchorOrientation');
    const rules = cssRules(morphCss);
    const vbar = rules.find((r) => r.selector === 'body.qm-vertical .surface.is-bar');
    expect(vbar, 'vertical bar rule not found').toBeTruthy();
    expect(squeeze(vbar.body)).toContain('width:11px');
    expect(squeeze(vbar.body)).toContain('height:52px');
    expect(rules.find((r) => r.selector === 'body.qm-vertical .surface.is-pill'),
      'the hovered pill must NOT have a vertical twin').toBeFalsy();
    expect(squeeze(collapsedPillCss)).not.toContain('body.qm-vertical#regionIdle{flex-direction:column');
    expect(floatSq).toContain("constisVertical=v==='middle'&&(h==='left'||h==='right')");
    expect(floatSq).toContain("b.classList.toggle('qm-vertical',isVertical)");
    expect(floatSq).not.toContain("if(wasVertical!==isVertical)");
    const nosnap = squeeze(read('css', 'surface-morph.css'));
    expect(nosnap).toContain('body.qm-nosnap.pill,');
    expect(nosnap).toContain('body.qm-nosnap#collapsedView*{transition:none!important;}');
    const zone = squeeze(stripComments(fnSource(windowManagerSrc, '_anchorZone')));
    expect(zone).toContain("anchorOrientation(_pillAnchor())==='vertical'");
  });
});
