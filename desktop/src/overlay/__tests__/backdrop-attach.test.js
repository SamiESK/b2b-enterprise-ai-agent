import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, readFileSync as read } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import Module from 'module';
import os from 'os';
import path from 'path';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const require = createRequire(import.meta.url);

const BACKDROP_JS = path.join(DESKTOP, 'lib', 'backdrop.js');
const CRASHLOG_JS = path.join(DESKTOP, 'lib', 'crashLog.js');
const WM_SRC = readFileSync(path.join(DESKTOP, 'lib', 'windowManager.js'), 'utf8');
const MAIN_SRC = readFileSync(path.join(DESKTOP, 'main.js'), 'utf8');
const BD_SRC = readFileSync(BACKDROP_JS, 'utf8');

function code(src) {
  return String(src).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
}

const squeeze = (s) => String(s).replace(/\s+/g, '');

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


describe('windowManager attaches the composition backdrop to the strip window', () => {
  it('goes through the choke point, not through native/qm-backdrop directly', () => {
    expect(WM_SRC).toMatch(/require\(\s*['"]\.\/backdrop['"]\s*\)/);
    expect(WM_SRC).not.toMatch(/require\s*\(\s*['"][^'"]*qm-backdrop/);
  });

  it('attaches at ready-to-show, before anything else paints', () => {
    const i = WM_SRC.indexOf('win.once("ready-to-show"');
    expect(i, 'the win32 ready-to-show hook must still exist').toBeGreaterThan(-1);
    const head = code(WM_SRC.slice(i, WM_SRC.indexOf('WS_EX_NOACTIVATE', i)));
    expect(head).toMatch(/_attachBackdrop\(\)/);
    expect(head.indexOf('_attachBackdrop()')).toBeLessThan(head.indexOf('_applyWcaForViewMode()'));
    expect(head.indexOf('_attachBackdrop()')).toBeLessThan(head.indexOf('_applyNativeGlassForViewMode()'));
    expect(head.indexOf('_applyNativeGlassForViewMode()')).toBeLessThan(head.indexOf("startsWith('win')"));
  });

  it('asks for acrylic, kills Mica, disables DWM rounding, and passes an EXPLICIT shape', () => {
    const i = WM_SRC.indexOf('backdrop.attach(win, {');
    expect(i, 'backdrop.attach(win, …) must exist').toBeGreaterThan(-1);
    const call = WM_SRC.slice(i, WM_SRC.indexOf('});', i));
    expect(call).toMatch(/material:\s*'acrylic'/);
    expect(call).toMatch(/killSystemBackdrop:\s*true/);
    expect(call).toMatch(/disableDwmRounding:\s*true/);
    expect(call).toMatch(/shape:\s*\{[^}]*x:\s*0[^}]*y:\s*0[^}]*\}/);
  });

  it('states the material explicitly after a successful attach', () => {
    expect(WM_SRC).toMatch(/backdrop\.setMaterial\(win,\s*'acrylic'\)/);
  });

  it('decides via isNativeShape — never by re-deriving the platform', () => {
    expect(WM_SRC).toMatch(/backdrop\.isNativeShape\(win\)/);
    expect(WM_SRC).not.toMatch(/backdrop\.isSupported/);
  });

  it('falls back to the WCA path when attach fails — the strip is never left bare', () => {
    const i = WM_SRC.indexOf('win.once("ready-to-show"');
    const head = code(WM_SRC.slice(i, WM_SRC.indexOf('WS_EX_NOACTIVATE', i)));
    expect(head).toMatch(/if\s*\(!_native\)\s*_killSystemBackdrop\(win\)/);
    const attachFn = WM_SRC.slice(WM_SRC.indexOf('const _attachBackdrop'), WM_SRC.indexOf('win.once("ready-to-show"'));
    expect(attachFn).toMatch(/const native = backdrop\.isNativeShape\(win\)/);
  });
});

describe('the collapsed glass shape is reconciled against the real window', () => {
  it("re-applies the capsule from the window's own resize event", () => {
    const i = WM_SRC.indexOf("win.on('resize'");
    expect(i, 'the strip resize handler must still exist').toBeGreaterThan(-1);
    const body = WM_SRC.slice(i, i + 1800);
    expect(body).toMatch(/_applyCollapsedGlass\(win\)/);
    expect(squeeze(body)).toMatch(/state\.pillViewMode!=='expanded'/);
  });

  it('is safe to call repeatedly — the applier is the one that decides', () => {
    const outer = code(fnBody(WM_SRC, '_applyCollapsedGlass'));
    const inner = code(fnBody(WM_SRC, '_setCollapsedGlass'));
    expect(outer).toMatch(/state\.stripMorphing\) return false/);
    expect(outer).toMatch(/_setCollapsedGlass\(win, boundsOverride, opts\)/);
    expect(inner).toMatch(/backdrop\.isNativeShape\(win\)/);
    expect(inner).toMatch(/pillViewMode === 'expanded'/);
    expect(inner).not.toMatch(/stripMorphing/);
  });
});

describe('windowManager detaches it again', () => {
  it("detaches in the strip window's 'closed' handler", () => {
    const i = WM_SRC.indexOf("win.on('closed', () => {\n    try { backdrop.detach(win); } catch {}\n    state.miniStripWindow = null;");
    expect(i, "the pill window's closed handler must detach").toBeGreaterThan(-1);
    expect(WM_SRC.slice(i, i + 700)).toMatch(/backdrop\.detach\(win\)/);
  });

  it('detaches in destroyPillWindow — the logout path that recreates the window', () => {
    const body = code(fnBody(WM_SRC, 'destroyPillWindow'));
    expect(body).toBeTruthy();
    expect(body).toMatch(/backdrop\.detach\(/);
    expect(body.indexOf('backdrop.detach(')).toBeLessThan(body.indexOf('.close()'));
  });
});


describe('WCA/DWM glass is NOT applied to the strip window on the native path', () => {
  it('_applyStripClipRegion bails out first (this also covers ipc/strip.js)', () => {
    const body = code(fnBody(WM_SRC, '_applyStripClipRegion'));
    expect(body).toMatch(/if \(backdrop\.isNativeShape\(win\)\) return;/);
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
    expect(body).toMatch(/if \(_applyNativeGlassForViewMode\(\)\) return;/);
    expect(body.indexOf('_applyNativeGlassForViewMode')).toBeLessThan(body.indexOf('_applyWcaAccentPolicy'));
    const nativeBranch = body.slice(0, body.indexOf('_applyWcaAccentPolicy'));
    expect(nativeBranch).not.toMatch(/_applyWcaAccentPolicy|_clearWcaAccentPolicy|_applyDwmRoundedCorners|_killSystemBackdrop/);
    const shared = WM_SRC.slice(WM_SRC.indexOf('const _applyNativeGlassForViewMode'));
    const sharedBody = shared.slice(0, shared.indexOf('\n  };'));
    expect(sharedBody).toMatch(/backdrop\.isNativeShape\(win\)/);
    expect(sharedBody).toMatch(/state\.stripMorphing/);
    expect(sharedBody).toMatch(/_applyCollapsedGlass\(win\)/);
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
    const i = WM_SRC.indexOf("win.on('resized', () => {");
    const body = code(WM_SRC.slice(i, WM_SRC.indexOf("\n  });", i)));
    expect(body).toMatch(/_applyStripClipRegion\(win\)/);
    expect(body).not.toMatch(/_applyWcaAccentPolicy/);
  });

  it("leaves macOS's vibrancy choreography completely alone", () => {
    expect(WM_SRC).toMatch(/if \(process\.platform === 'darwin'\) _setStripVib\(win, 'hud'\);/);
    expect(WM_SRC).toMatch(/if \(process\.platform === 'darwin'\) _setStripVib\(win, null\);/);
    for (const line of WM_SRC.split('\n')) {
      if (line.includes('_setStripVib(')) expect(line).not.toMatch(/isNativeShape/);
    }
  });

  it('leaves the dashboard / onboarding / picker / magic-dot acrylic users untouched', () => {
    for (const fn of ['_applyWcaAccentPolicy', '_killSystemBackdrop', '_applyDwmRoundedCorners']) {
      expect(code(fnBody(WM_SRC, fn))).not.toMatch(/isNativeShape/);
    }
    expect(WM_SRC).toMatch(/applyAcrylic:\s*\(win, opts\) =>/);
  });

  it('the FALLBACK is an instant snap — the old window tween is DELETED', () => {
    const driverBody = code(fnBody(WM_SRC, '_runSurfaceMorph'));
    expect(code(WM_SRC), 'the tween engine must be deleted').not.toMatch(/_tweenWindowBounds/);
    expect(code(WM_SRC), 'the tween timing const must be deleted').not.toMatch(/\bMORPH_MS\b/);
    expect(code(WM_SRC), 'the tween frame clock must be deleted').not.toMatch(/\b_frameMs\b/);
    expect(WM_SRC).toMatch(/_settled\('instant'\)/);
    expect(squeeze(driverBody)).toContain("else{try{win.setBounds(to);}catch{}_settled('instant');}");
    expect((WM_SRC.match(/backdrop\.animateShape\(/g) || []).length).toBe(2);
    expect(code(fnBody(WM_SRC, '_runMercury'))).toMatch(/backdrop\.animateShape\(win,/);
    expect(code(fnBody(WM_SRC, '_setCollapsedGlass'))).toMatch(/backdrop\.animateShape\(win,/);
    expect(WM_SRC).toMatch(/const LADDER_MS = 300;/);
    expect(WM_SRC).toMatch(/const LADDER_EASE = \[0\.33, 0\.66, 0\.4, 1\];/);
    const css = readFileSync(path.join(DESKTOP, 'css', 'surface-morph.css'), 'utf8');
    expect(css).toMatch(/width\s+\.30s var\(--qm-ladder-ease\)/);
    expect(css).toMatch(/--qm-ladder-ease:\s*cubic-bezier\(\.33, \.66, \.4, 1\)/);
    expect(css).toMatch(/--qm-ease:\s*cubic-bezier\(\.22, 1, \.36, 1\)/);
    for (const fn of ['_barRect', '_surfaceRect', '_panelBoundsFromPill']) {
      const b = code(fnBody(WM_SRC, fn)) || '';
      expect(b, `${fn} must stay free of the composition engine`).not.toMatch(/setShape|animateShape|backdrop\./);
    }
    const statics = WM_SRC.match(/backdrop\.setShape\(win,\s*\{[^}]*\}\s*\)/g) || [];
    expect(statics.length, 'the full-window panel shape must still be set').toBeGreaterThan(0);
    for (const call of statics) {
      expect(call, `an inline setShape literal must be the panel shape: ${call}`)
        .toMatch(/\{\s*x:\s*0,\s*y:\s*0,\s*radius:\s*PANEL_RADIUS\s*\}/);
    }
    const glass = code(fnBody(WM_SRC, '_setCollapsedGlass'));
    expect(glass).toMatch(/backdrop\.setShape\(win,\s*shape\)/);
    expect(glass).toMatch(/_collapsedGlassShape\(/);
  });
});


describe('the collapsed pill gets acrylic, clipped to its own capsule', () => {
  const glassFn = code(fnBody(WM_SRC, '_setCollapsedGlass'));
  const shapeFn = code(fnBody(WM_SRC, '_collapsedGlassShape'));

  it('no longer blanks the material while collapsed', () => {
    expect(WM_SRC).not.toMatch(/setMaterial\(win,\s*'none'\)/);
    expect(glassFn).toMatch(/backdrop\.setMaterial\(win,\s*'acrylic'\)/);
    expect(glassFn).toMatch(/backdrop\.setShape\(win,\s*shape\)/);
    expect(glassFn.indexOf('setMaterial')).toBeLessThan(glassFn.indexOf('setShape'));
  });

  it('decides on isNativeShape alone — never on process.platform', () => {
    expect(glassFn).toMatch(/if \(!backdrop\.isNativeShape\(win\)\) return false;/);
    expect(glassFn).not.toMatch(/process\.platform/);
    expect(shapeFn).not.toMatch(/process\.platform/);
  });

  it('is inert while expanded, and while a morph is running for everyone but the settle', () => {
    expect(glassFn).toMatch(/state\.pillViewMode === 'expanded'\) return false/);
    expect(code(fnBody(WM_SRC, '_applyCollapsedGlass'))).toMatch(/state\.stripMorphing\) return false/);
  });

  it('builds the shape from surfaceGeometry — no inline geometry in windowManager', () => {
    expect(WM_SRC).toMatch(/require\(\s*['"]\.\/surfaceGeometry['"]\s*\)/);
    for (const fn of ['shapeForRung', 'toWindowSpace', 'radiusFor', 'inflate']) {
      expect(shapeFn, `_collapsedGlassShape must go through surfaceGeometry.${fn}`)
        .toMatch(new RegExp(`surfaceGeometry\\.${fn}\\(`));
    }
    expect(shapeFn).toMatch(/surfaceGeometry\.toWindowSpace\([\s\S]*?bounds\)/);
    expect(shapeFn).toMatch(/radius:\s*surfaceGeometry\.radiusFor\(/);
    expect(shapeFn).not.toMatch(/radius:\s*\d/);
  });

  it('follows the RUNG — the pill changes size constantly', () => {
    expect(shapeFn).toMatch(/state\.pillRung/);
    expect(shapeFn).toMatch(/surfaceGeometry\.RUNGS\[/);
    expect(squeeze(shapeFn)).toMatch(/:'bar'/);
  });

  it('is re-applied everywhere the capsule can move', () => {
    const pillIpc = readFileSync(path.join(DESKTOP, 'ipc', 'pill.js'), 'utf8');
    const rung = pillIpc.slice(pillIpc.indexOf('ipcMain.on("pill-rung"'));
    expect(rung.slice(0, 800)).toMatch(/windowManager\.refreshPillGlass\(!!\(r && r\.live\)\)/);
    expect(WM_SRC).toMatch(/function refreshPillGlass\(snapLive\)/);
    expect(WM_SRC).toMatch(/^\s*refreshPillGlass,$/m);
    const busy = code(pillIpc.slice(pillIpc.indexOf('ipcMain.on("pill-busy-width"')));
    expect(squeeze(busy.slice(0, 400))).not.toMatch(/state\.pillRung=\{/);
    expect(squeeze(busy.slice(0, 400))).toMatch(/setPillBusyWidth\(w\)/);
    for (const fn of ['setPillBusyWidth', 'resetPillWidth']) {
      expect(code(fnBody(WM_SRC, fn))).toMatch(/_applyCollapsedGlass\(/);
    }
    const resnapStart = WM_SRC.indexOf('const resnap = () =>');
    const resnap = WM_SRC.slice(resnapStart, WM_SRC.indexOf('screen.on(\'display-removed\'', resnapStart));
    expect(resnap).toMatch(/_applyCollapsedGlass\(/);
    expect(squeeze(WM_SRC)).toContain('_setCollapsedGlass(win,want)');
  });

  it('expand releases the capsule BEFORE the window is resized — on BOTH engines', () => {
    const expandSrc = code(fnBody(WM_SRC, 'expandStrip'));
    const driver = code(fnBody(WM_SRC, '_runSurfaceMorph'));

    const before = expandSrc.slice(expandSrc.indexOf('beforeBox:'), expandSrc.indexOf('afterBox:'));
    expect(before, "expandStrip must have a beforeBox hook").toBeTruthy();

    expect(before).toMatch(/backdrop\.setShape\(win, \{ x: 0, y: 0, radius: PANEL_RADIUS \}\)/);
    expect(before).toMatch(/backdrop\.isNativeShape\(win\)/);
    expect(squeeze(before)).toContain('if(!mercury&&backdrop.isNativeShape(win))');

    const hook = driver.indexOf('h.beforeBox(mercury)');
    const stage = driver.indexOf('_startMercuryStage(win, mercury)');
    const tween = driver.indexOf('win.setBounds(from)');
    expect(hook).toBeGreaterThan(-1);
    expect(stage, 'the driver must stage the window under Mercury').toBeGreaterThan(hook);
    expect(tween, 'the driver must start the tween at `from`').toBeGreaterThan(hook);

    const stageSrc = code(fnBody(WM_SRC, '_startMercuryStage'));
    expect(stageSrc).toMatch(/win\.setBounds\(\{ x: s\.x, y: s\.y, width: s\.width, height: s\.height \}\)/);
    expect(stageSrc).toMatch(/backdrop\.setShape\(win, shape\)/);
    expect(stageSrc.indexOf('setBounds')).toBeLessThan(stageSrc.indexOf('setShape'));
  });
});


describe('MERCURY — the pill ⇄ strip morph on the composition path', () => {
  const expandSrc = code(fnBody(WM_SRC, 'expandStrip'));
  const collapseSrc = code(fnBody(WM_SRC, 'collapseStrip'));
  const driverSrc = code(fnBody(WM_SRC, '_runSurfaceMorph'));
  const specSrc = code(fnBody(WM_SRC, '_mercurySpec'));
  const forSrc = code(fnBody(WM_SRC, '_mercuryFor'));
  const stageSrc = code(fnBody(WM_SRC, '_startMercuryStage'));
  const runSrc = code(fnBody(WM_SRC, '_runMercury'));
  const payloadSrc = code(fnBody(WM_SRC, '_mercuryPayload'));

  it('runs as ONE animateShape carrying a key-frame list', () => {
    expect(runSrc).toMatch(/backdrop\.animateShape\(win,/);
    expect(squeeze(runSrc)).toMatch(/const_dropZero=spec\.resume&&!backdrop\.capabilities\(\)\.requiresFrameAtZero/);
    expect(squeeze(runSrc)).toMatch(/const_frames=_dropZero\?spec\.glass\.slice\(1\):spec\.glass/);
    expect(squeeze(runSrc)).toMatch(/ms:spec\.ms/);
    expect(squeeze(runSrc)).toMatch(/easing:spec\.easing/);
  });

  it('decides on isNativeShape alone — never on process.platform', () => {
    expect(specSrc).toMatch(/if \(!backdrop\.isNativeShape\(win\)\) return (?:null|_bail\()/);
    expect(specSrc).not.toMatch(/process\.platform/);
    expect(forSrc).not.toMatch(/process\.platform/);
    expect(squeeze(driverSrc)).toContain("else{try{win.setBounds(to);}catch{}_settled('instant');}");
    expect(squeeze(driverSrc)).toContain('if(mercury){_runMercury(win,mercury');
    for (const [label, src] of [['expandStrip', expandSrc], ['collapseStrip', collapseSrc]]) {
      expect(src, `${label} must not run its own engine dispatch`).not.toMatch(/_tweenWindowBounds\(/);
      expect(src, `${label} must not run its own Mercury dispatch`).not.toMatch(/_runMercury\(/);
      expect(src, `${label} must go through the shared driver`).toMatch(/_runSurfaceMorph\(win, '(expand|collapse)'/);
    }
  });

  it('THE WINDOW IS SIZED ONCE AND NOT TWEENED', () => {
    expect((stageSrc.match(/setBounds\(/g) || []).length).toBe(1);
    expect(stageSrc).not.toMatch(/setTimeout|setInterval|requestAnimationFrame|hrtime|_frameMs/);
    expect(squeeze(driverSrc)).toContain('if(mercury)_startMercuryStage(win,mercury)');
    for (const [label, src] of [['expandStrip', expandSrc], ['collapseStrip', collapseSrc]]) {
      expect(src, `${label} must not stage the window itself`).not.toMatch(/_startMercuryStage\(/);
    }
    const runNoProbe = runSrc.replace(/if \(process\.env\.QM_MORPH_PROBE[\s\S]*?\n {6}\}\n/, '');
    expect((runNoProbe.match(/setTimeout\(/g) || []).length).toBe(1);
    expect(squeeze(runNoProbe)).toContain('}, spec.ms);'.replace(/\s+/g, ''));
    expect(runSrc).toMatch(/process\.env\.QM_MORPH_PROBE === '1'/);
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
    for (const [label, src] of [['_mercurySpec', specSrc], ['expandStrip', expandSrc], ['collapseStrip', collapseSrc]]) {
      expect(src, `${label} must not re-type Mercury's multipliers`).not.toMatch(/2\.40?\b|1\.04|0\.44|0\.86|1\.02/);
    }
    expect(specSrc).not.toMatch(/620/);
    expect(runSrc).not.toMatch(/620/);
    expect(forSrc).toMatch(/surfaceGeometry\.characterFor\(_char\)\.resumeMs/);
  });

  it('ONE SOURCE OF TRUTH: main computes the frames, the renderer receives them', () => {
    expect(payloadSrc).toMatch(/frames: spec\.css/);
    expect(payloadSrc).toMatch(/fade: spec\.fade/);
    expect(payloadSrc).toMatch(/ms: spec\.ms/);
    expect(payloadSrc).toMatch(/easing: spec\.cssEasing/);
    expect(payloadSrc).toMatch(/stage: \{ w: spec\.stage\.width, h: spec\.stage\.height \}/);
    expect(payloadSrc).toMatch(/engine: 'mercury'/);
    expect(squeeze(driverSrc))
      .toMatch(/_sendWhenLoaded\(win,'surface-morph',mercury\?_mercuryPayload\(mercury,mode/);
    for (const [label, src] of [['expandStrip', expandSrc], ['collapseStrip', collapseSrc]]) {
      expect(src, `${label} must not build its own morph payload`).not.toMatch(/_mercuryPayload\(/);
    }
    const RENDERER = readFileSync(path.join(DESKTOP, 'src', 'strip', 'ipc-handlers.js'), 'utf8');
    const merc = code(RENDERER.slice(RENDERER.indexOf('const _mercStart ='), RENDERER.indexOf('const _PIN =')));
    expect(merc, 'the clip must not animate — it is main-thread work').not.toMatch(/surface\.animate\(/);
    expect(merc).toMatch(/surface\.style\.clipPath =/);
    expect(merc).toMatch(/layer\.animate\(/);
    expect(merc).toMatch(/duration: ms/);
    expect(merc, 'the renderer must not re-type the duration').not.toMatch(/620|380/);
    expect(merc, 'the renderer must not re-type the curve').not.toMatch(/cubic-bezier/);
    expect((merc.match(/easing: 'linear'/g) || []).length).toBe(1);
  });

  it('the GLASS LEADS THE CONTENT — the compositor gets the inflated list', () => {
    expect(runSrc).toMatch(/spec\.glass/);
    expect(runSrc, 'the compositor must never be handed the un-inflated boxes').not.toMatch(/spec\.css/);
    expect(payloadSrc, 'the renderer must never be handed the inflated boxes').not.toMatch(/spec\.glass/);
    expect(stageSrc, 'the start shape is a glass frame too').toMatch(/spec\.glass\[0\]/);
  });

  it('brackets the content fade to the part of the curve that can contain it', () => {
    expect(payloadSrc).toMatch(/reveal: spec\.reveal/);
    expect(specSrc).toMatch(/content:/);
    expect(specSrc).not.toMatch(/0\.78|0\.8\b/);
  });

  it('hands a morph that TRAVELS back to the window tween', () => {
    expect(squeeze(specSrc)).toContain('stage.width*stage.height>endArea*MERCURY_STAGE_MAX');
    expect(WM_SRC).toMatch(/const MERCURY_STAGE_MAX = \d/);
  });

  it('an interrupt reuses the stage, drops key frame 0, and cannot be landed on', () => {
    expect(squeeze(forSrc)).toContain('stage:prev.stage');
    expect(squeeze(forSrc)).toContain('resume:true');
    expect(squeeze(stageSrc)).toContain('if(spec.resume)return;');
    expect(squeeze(runSrc)).toMatch(/_dropZero\?spec\.glass\.slice\(1\)/);
    expect(runSrc).toMatch(/_supersedeMercury\(\)/);
    expect(squeeze(runSrc)).toContain('if(seq!==state._morphSeq)return');
    const sup = code(fnBody(WM_SRC, '_supersedeMercury'));
    expect(sup).toMatch(/state\._morphSeq/);
    expect(sup).toMatch(/clearTimeout\(state\._morphTimer\)/);
    expect(sup).toMatch(/clearTimeout\(state\._surfTween\)/);
    expect(driverSrc, 'the driver must supersede the morph it replaces').toMatch(/_supersedeMercury\(\);/);
    expect(driverSrc.indexOf('_mercuryFor('), 'the old spec must be read before it is retired')
      .toBeLessThan(driverSrc.indexOf('_supersedeMercury();'));
    expect(squeeze(WM_SRC)).toContain("win.on('resize'");
  });

  it('does not neck twice', () => {
    expect(forSrc).toMatch(/skipApproach:/);
    expect(squeeze(forSrc)).toMatch(/live\.h>restH\*1\.5/);
  });

  it('the expand settle re-shapes the glass BEFORE the window shrinks to the panel', () => {
    const settle = expandSrc.slice(expandSrc.indexOf('settle: (mercury)'));
    expect(settle).toMatch(/if \(mercury\)/);
    const shape = settle.indexOf('backdrop.setShape');
    const bounds = settle.indexOf('win.setBounds(to)');
    expect(shape).toBeGreaterThan(-1);
    expect(bounds).toBeGreaterThan(shape);
  });

  it('the collapse settle is FORKED BY ENGINE, and Mercury lands the box first', () => {
    const settle = collapseSrc.slice(collapseSrc.indexOf('settle: (mercury)'));
    expect(settle, 'the collapse settle must take the engine').toMatch(/if \(mercury\)/);

    const merc = settle.slice(settle.indexOf('if (mercury)'), settle.indexOf('} else {'));
    expect(merc.indexOf('_restoreCollapsedChrome(win)')).toBeGreaterThan(-1);
    expect(merc.indexOf('_restoreCollapsedChrome(win)')).toBeLessThan(merc.indexOf('win.setBounds(want)'));
    expect(merc.indexOf('win.setBounds(want)')).toBeLessThan(merc.indexOf('_setCollapsedGlass(win, want)'));

    const fall = settle.slice(settle.indexOf('} else {'), settle.indexOf('win.setOpacity'));
    expect(fall.indexOf('_setCollapsedGlass(win, want)')).toBeGreaterThan(-1);
    expect(fall.indexOf('_setCollapsedGlass(win, want)')).toBeLessThan(fall.indexOf('_restoreCollapsedChrome(win)'));
    expect(fall.indexOf('_restoreCollapsedChrome(win)')).toBeLessThan(fall.indexOf('win.setBounds(want)'));
  });

  it('BOTH directions settle through Mercury\'s own settle and say so', () => {
    expect(driverSrc).toMatch(/console\.log\(`\[winmgr\] \$\{mode\} settled \(\$\{engine\}\)`\)/);
    expect(driverSrc).toMatch(/_runMercury\(win, mercury, \(\) => _settled\('mercury'\)\)/);
    expect(driverSrc).toMatch(/_settled\('instant'\)/);
    expect(code(WM_SRC), 'the old hardcoded settle log must be gone')
      .not.toMatch(/settled \(surface morph\)/);
    expect(driverSrc).toMatch(/\[winmgr\] \$\{mode\} start \(\$\{mercury \? 'mercury' : 'instant \(no native glass\)'\}\)/);
  });

  it('NO WINDOW RESIZE IS EVER VISIBLE MID-MORPH — the flag outlives the landing', () => {
    const settleFn = driverSrc.slice(driverSrc.indexOf('const _settled'));
    expect(settleFn.indexOf('h.settle(merc)')).toBeGreaterThan(-1);
    expect(settleFn.indexOf('h.settle(merc)'), 'the flag must be cleared AFTER the settle body')
      .toBeLessThan(settleFn.indexOf('state.stripMorphing = false; }, MORPH_SETTLE_HOLD_MS'));
    expect(settleFn).toMatch(/setTimeout\(\(\) => \{ state\.stripMorphing = false; \}, MORPH_SETTLE_HOLD_MS\)/);
    expect(WM_SRC).toMatch(/const MORPH_SETTLE_HOLD_MS = \d+/);
    expect((settleFn.match(/state\.stripMorphing = false/g) || []).length).toBe(2);
    const resize = WM_SRC.slice(WM_SRC.indexOf("win.on('resize'"));
    expect(squeeze(resize.slice(0, 200))).toContain('if(state.stripMorphing)return;');
    expect(squeeze(code(fnBody(WM_SRC, 'setPillBusyWidth'))), 'setPillBusyWidth must not fight a morph')
      .toContain('if(state.stripMorphing)return_deferBusyWidth(width);');
    expect(squeeze(code(fnBody(WM_SRC, 'resetPillWidth'))), 'resetPillWidth must not fight a morph')
      .toContain('if(state.stripMorphing)return_deferBusyWidth(0);');
    const defer = code(fnBody(WM_SRC, '_deferBusyWidth'));
    expect(defer).not.toMatch(/setBounds|setMinimumSize|setMaximumSize/);
    expect(squeeze(defer)).toContain('setPillBusyWidth(w);elseresetPillWidth();');
    expect(squeeze(defer)).toContain('if(state.stripMorphing){');
  });

  it("the close's tidy-up lands AFTER the collapse, not at t=0, and never empties the thread", () => {
    const send = collapseSrc.indexOf("send('strip-closed')");
    expect(send, 'the tidy-up must still be sent').toBeGreaterThan(-1);
    expect(send, 'the tidy-up must live in the post-settle hook')
      .toBeGreaterThan(collapseSrc.indexOf('afterSettle:'));
    expect(collapseSrc.slice(0, collapseSrc.indexOf('_runSurfaceMorph(')))
      .not.toMatch(/strip-closed|strip-reset/);
    expect(collapseSrc).not.toMatch(/strip-reset/);
  });

  it('both directions describe the pill end with the SAME endpoint helper', () => {
    expect(squeeze(expandSrc)).toContain('constfrom=_surfaceRect()');
    expect(squeeze(collapseSrc)).toContain('_pillTo=_surfaceRect()');
    expect(collapseSrc, 'collapse must not re-introduce the unconditional bar')
      .not.toMatch(/_barRect\(\)/);
  });

  it('the size-constraint relax is shared, so a wide stage is never clamped', () => {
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
    expect(glassFn.indexOf('isNativeShape')).toBeLessThan(glassFn.indexOf('state.stripGlass = true'));
  });

  it('every fallback clears it — an opaque pill is the safe failure', () => {
    expect(code(fnBody(WM_SRC, '_clearGlassFlag'))).toMatch(/state\.stripGlass = false/);
    expect((squeeze(src).match(/if\(!_setCollapsedGlass\(win,want\)\)_clearGlassFlag\(win\)/g) || []).length).toBe(2);
    const wca = code(WM_SRC.slice(WM_SRC.indexOf('\n    _applyWcaForViewMode = () => {')));
    const collapsedBranch = wca.slice(wca.indexOf('_clearWcaAccentPolicy(win);'), wca.indexOf('};'));
    expect(collapsedBranch).toMatch(/_clearGlassFlag\(win\)/);
  });

  it('the CSS is gated on that flag, for every collapsed rung', () => {
    const css = readFileSync(path.join(DESKTOP, 'css', 'surface-morph.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .map((m) => ({ sel: m[1].trim().replace(/\s+/g, ' '), body: m[2] }));
    const glassRules = rules.filter((r) => /qm-glass(?!\))/.test(r.sel) && /background|border|opacity/.test(r.body));
    expect(glassRules.length, 'no collapsed-on-glass rules found').toBeGreaterThanOrEqual(4);
    const valueOf = (body, prop) => {
      const m = new RegExp(`(?:^|;|\\n)\\s*${prop}\\s*:([^;]*)`).exec(body);
      return m ? m[1].replace(/!important/g, '').trim() : null;
    };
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
    expect(css).toMatch(/qm-glass[^{]*\.surface\.is-bar\s*\{/);
    expect(css).toMatch(/qm-glass[^{]*\.surface\.is-busy/);
    expect(css).toMatch(/qm-glass[^{]*:not\(\.state-listening\)/);

    const shadeRules = rules.filter((r) => SHADE.test(String(valueOf(r.body, 'background'))));
    expect(shadeRules.length, 'the shade rule went missing').toBe(1);
    expect(shadeRules[0].sel).toMatch(/:not\(\.qm-morphing\)/);
    expect(shadeRules[0].sel, 'must land on the node the pill and panel SHARE')
      .toMatch(/\.pill\.surface$/);
  });
});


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
    process.env.QM_BACKDROP = '0';
    const bd = freshBackdrop();
    bd.setDisabled(false);
    expect(bd.diagnostics().optOut).toBe(true);
    expect(bd.diagnostics().engineAvailable).toBe(false);
  });

  it('does not disable the OTHER glass engine — that is the whole point', () => {
    process.env.QM_BACKDROP = '0';
    const bd = freshBackdrop();
    expect(bd.isDisabled()).toBe(false);
    expect(WM_SRC).toMatch(/let _glassDisabled = process\.env\.QM_NO_NATIVE_GLASS === '1'/);
  });
});


describe('main.js wires the shim', () => {
  it('forwards the kill switch from the same place as windowManager.setGlassDisabled', () => {
    expect(MAIN_SRC).toMatch(/backdrop\.setDisabled\(store\.get\('disableNativeGlass', false\)\)/);
    const a = MAIN_SRC.indexOf("windowManager.setGlassDisabled(store.get('disableNativeGlass'");
    const b = MAIN_SRC.indexOf("backdrop.setDisabled(store.get('disableNativeGlass'");
    expect(a).toBeGreaterThan(-1);
    expect(b - a).toBeGreaterThan(0);
    expect(b - a).toBeLessThan(600);
  });

  it('feeds the crash breaker the boot outcome', () => {
    expect(MAIN_SRC).toMatch(/const outcome = checkAndArmSessionStamp\(\)/);
    expect(MAIN_SRC).toMatch(/backdrop\.noteLaunchOutcome\(outcome\)/);
  });

  it('logs the capability report once at startup', () => {
    expect((MAIN_SRC.match(/backdrop\.diagnostics\(\)/g) || []).length).toBe(1);
  });

  it('the tray glass toggle also detaches the backdrop', () => {
    const i = WM_SRC.indexOf('store.set("disableNativeGlass", !on)');
    expect(i).toBeGreaterThan(-1);
    expect(WM_SRC.slice(i, i + 600)).toMatch(/backdrop\.setDisabled\(!on\)/);
  });
});


describe('crashLog.checkAndArmSessionStamp tracks consecutive dirty shutdowns', () => {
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
    Module._load = function (request, ...rest) {
      if (request === 'electron') return { app: { isPackaged: false, getPath: () => tmp } };
      return origLoad.call(this, request, ...rest);
    };
    delete require.cache[require.resolve(CRASHLOG_JS)];
    const devLog = require(CRASHLOG_JS);
    devLog.checkAndArmSessionStamp();
    devLog.checkAndArmSessionStamp();
    expect(() => read(stampPath(), 'utf8')).toThrow();
    expect(JSON.parse(read(path.join(tmp, 'session-stamp-dev.json'), 'utf8')).dirtyStreak).toBe(1);
  });

  it('first run: nothing known, streak 0', () => {
    const r = crashLog.checkAndArmSessionStamp();
    expect(r.prevClean).toBeNull();
    expect(r.dirtyStreak).toBe(0);
  });

  it('counts dirty sessions upward across launches, and the count survives in the file', () => {
    crashLog.checkAndArmSessionStamp();
    expect(stamp().clean).toBe(false);

    const l2 = crashLog.checkAndArmSessionStamp();
    expect(l2.prevClean).toBe(false);
    expect(l2.dirtyStreak).toBe(1);
    expect(stamp().dirtyStreak).toBe(1);

    const l3 = crashLog.checkAndArmSessionStamp();
    expect(l3.dirtyStreak).toBe(2);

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

describe('backdrop.cpp survives an easing the compositor will not accept', () => {
  const CPP = readFileSync(
    path.join(DESKTOP, 'native', 'qm-backdrop', 'src', 'backdrop.cpp'), 'utf8');
  const CPP_CODE = CPP.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('creates each frame curve through MakeEase, not a bare Create call', () => {
    const loop = CPP_CODE.slice(CPP_CODE.indexOf('std::vector<wuc::CompositionEasingFunction> eases'),
                                CPP_CODE.indexOf('const auto dur'));
    expect(loop).toMatch(/MakeEase\(kfs\[f\]\.ease/);
    expect(loop).not.toMatch(/CreateCubicBezierEasingFunction/);
  });

  it('MakeEase falls back exact → clamped → linear, and every step is guarded', () => {
    const fn = CPP_CODE.slice(CPP_CODE.indexOf('wuc::CompositionEasingFunction MakeEase'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect((body.match(/CreateCubicBezierEasingFunction/g) || []).length).toBe(2);
    expect(body).toMatch(/CreateLinearEasingFunction/);
    expect((body.match(/catch \(\.\.\.\) \{\}/g) || []).length).toBe(2);
    expect(body).toMatch(/v < 0\.0f \? 0\.0f : \(v > 1\.0f \? 1\.0f : v\)/);
  });

  it('reports the degradation instead of flattening Mercury silently', () => {
    expect(CPP_CODE).toMatch(/SetB\(out, "easingClamped", true\)/);
    expect(CPP_CODE).toMatch(/SetB\(out, "easingLinearised", true\)/);
    expect(WM_SRC).toMatch(/easingClamped/);
    expect(WM_SRC).toMatch(/easingLinearised/);
  });

  it('a rejection names WHICH of the four native steps refused', () => {
    for (const s of ['"clip"', '"easing"', '"build"', '"commit"']) {
      expect(CPP_CODE, `step ${s} is never marked`).toMatch(
        new RegExp(`step = ${s}`));
    }
    const catches = CPP_CODE.slice(CPP_CODE.indexOf('step = "commit"'));
    expect(catches).toMatch(/Fail\(out, step,/);
    expect(catches).toMatch(/SetS\(out, "hr", HrToString/);
    expect(WM_SRC).toMatch(/step: r && r\.failedStep/);
    expect(WM_SRC).toMatch(/hr: r && r\.hr/);
  });
});

describe('backdrop.cpp commits each clip property independently', () => {
  const CPP = readFileSync(
    path.join(DESKTOP, 'native', 'qm-backdrop', 'src', 'backdrop.cpp'), 'utf8');
  const CPP_CODE = CPP.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const COMMIT = CPP_CODE.slice(CPP_CODE.indexOf('step = "commit"'),
                                CPP_CODE.indexOf('catch (const winrt::hresult_error& e)',
                                                 CPP_CODE.indexOf('step = "commit"')));

  it('never calls StartAnimation unguarded', () => {
    expect(COMMIT).not.toMatch(/\bclip\.StartAnimation\(/);
    expect(COMMIT).toMatch(/TryStart\(b->clip, kEdgeProps\[i\]/);
    expect(COMMIT).toMatch(/TryStart\(b->clip, kRadiusProps\[i\]/);
  });

  it('lands the destination on any property it could not animate', () => {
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
    const total = COMMIT.slice(COMMIT.indexOf('if (started == 0)'));
    expect(total).toMatch(/Fail\(out, "commit"/);
    expect(total).toMatch(/settledToLastFrame/);
  });
});

describe('a refused corner radius falls back to the roundest endpoint', () => {
  const CPP = readFileSync(
    path.join(DESKTOP, 'native', 'qm-backdrop', 'src', 'backdrop.cpp'), 'utf8');
  const CPP_CODE = CPP.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const geo = require(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'));

  it('radiusFor IS the render clamp — that equivalence is the whole trick', () => {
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
      const { glass } = geo.mercuryKeyframes(a, b, {
        mode, fromRadius: mode === 'expand' ? 4.5 : 24, toRadius: mode === 'expand' ? 24 : 4.5,
        stage: { x: 0, y: 0, w: 430, h: 762 }, character: 'mercury',
      });
      expect(glass.length, `${mode} produced no glass frames`).toBe(3);
      for (const k of glass) {
        const rendered = Math.min(24, Math.min(k.w, k.h) / 2);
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
    const commit = CPP_CODE.slice(CPP_CODE.indexOf('step = "commit"'));
    const radii = commit.slice(commit.indexOf('kRadiusProps[i], radAnim[i]'));
    expect(radii).toMatch(/\(std::max\)\(start\.tl, dest\.tl\)/);
    expect(radii).toMatch(/\(std::max\)\(start\.br, dest\.br\)/);
    expect(radii).not.toMatch(/[^)]std::max\(/);
    expect(CPP_CODE).toMatch(/#include <algorithm>/);
  });

  it('still ATTEMPTS the radius animation, so a future OS just works', () => {
    const commit = CPP_CODE.slice(CPP_CODE.indexOf('step = "commit"'));
    expect(commit).toMatch(/TryStart\(b->clip, kRadiusProps\[i\], radAnim\[i\]\)/);
  });
});

describe('an off-ladder rung report cannot resize the collapsed capsule', () => {
  const geo = require(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'));
  const WINDOW = { x: 1570, y: 1262, width: 300, height: 130 };

  const shapeFor = (r) => {
    const known = !!(r && r.rung && geo.RUNGS[r.rung]);
    const rung = known ? r.rung : 'bar';
    const capW = Math.max(0, Math.round(WINDOW.width) - 8);
    const capH = Math.max(0, Math.round(WINDOW.height) - 8);
    const measured = known && geo.isMeasuredRung(rung);
    const declaredH = (geo.RUNGS[rung] || {}).h || 46;
    const useH = measured && geo.measuresHeight(rung);
    const tooTall = measured && r.h > declaredH * 3;
    const plausibleH = !useH || (r.h >= declaredH / 2 && r.h <= declaredH * 3);
    const minW = (geo.RUNGS.bar || {}).w || 46;
    const wantW = (measured && !tooTall && r.w >= minW) ? Math.min(Math.round(r.w), capW) : undefined;
    const wantH = (useH && !tooTall && plausibleH && r.h > 0) ? Math.min(Math.round(r.h), capH) : undefined;
    return geo.toWindowSpace(geo.inflate(geo.shapeForRung(rung, WINDOW, { w: wantW, h: wantH }), 1), WINDOW);
  };

  it('a panel-sized report lands on the bar, not on the whole window', () => {
    const s = shapeFor({ rung: 'panel', w: 411, h: 746 });
    expect(s.w).toBeLessThanOrEqual(56);
    expect(s.h).toBeLessThanOrEqual(14);
    expect(s).toEqual(shapeFor(null));
  });

  it('no collapsed rung may fill the pill window', () => {
    for (const r of [{ rung: 'panel', w: 411, h: 746 }, { rung: 'panel', w: 9999, h: 9999 },
                     { rung: 'nonsense', w: 411, h: 746 }, null, undefined,
                     { rung: 'bar', w: 52, h: 11 }, { rung: 'pill', w: 132, h: 46 },
                     { rung: 'busy', w: 280, h: 46 }]) {
      const s = shapeFor(r);
      expect(s.h, `${JSON.stringify(r)} produced a full-height slab`).toBeLessThan(WINDOW.height - 8);
    }
  });

  it('a measured rung still gets its measurements', () => {
    expect(shapeFor({ rung: 'busy', w: 280, h: 46 }).w).toBe(282);
    expect(shapeFor({ rung: 'notify', w: 300, h: 88 }).h).toBe(90);
  });

  it('notify is ON the ladder, so a toast keeps its glass', () => {
    expect(geo.RUNGS.notify).toBeTruthy();
    expect(geo.RUNG_RADIUS.notify).toBe(999);
    expect(shapeFor({ rung: 'notify', w: 300, h: 88 }).h)
      .toBeGreaterThan(shapeFor({ rung: 'bar', w: 52, h: 11 }).h);
  });

  it('windowManager rejects the name and the numbers together', () => {
    const fn = WM_SRC.slice(WM_SRC.indexOf('function _collapsedGlassShape('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toMatch(/const known = !!\(r && r\.rung && surfaceGeometry\.RUNGS\[r\.rung\]\)/);
    expect(body).toMatch(/const measured = known && surfaceGeometry\.measuresWidth\(rung, \{ askPill: _askPill\(\) \}\)/);
    expect(geo.measuresWidth('processing', { askPill: true })).toBe(false);
    expect(geo.MEASURED_RUNGS).toEqual(expect.arrayContaining(['busy', 'notify']));
    expect(geo.MEASURED_RUNGS).not.toContain('processing');
    for (const r of geo.MEASURED_RUNGS) expect(geo.RUNGS[r]).toBeTruthy();
    expect(body).toMatch(/wantW = \(measured && !tooTall && r\.w >= minW\)/);
    expect(body).toMatch(/wantH = \(useH && !tooTall && plausibleH && r\.h > 0\)/);
    expect(body).toMatch(/surfaceGeometry\.measuresHeight\(rung\)/);
    expect(body).toMatch(/r\.h >= declaredH \/ 2 && r\.h <= declaredH \* 3/);
    expect(body).not.toMatch(/\(r && r\.[wh] > 0\)/);
  });
});

describe('the native glass engine is one contract with two implementations', () => {
  const NATIVE = path.join(DESKTOP, 'native', 'qm-backdrop');
  const GYP = readFileSync(path.join(NATIVE, 'binding.gyp'), 'utf8');
  const IDX = readFileSync(path.join(NATIVE, 'index.js'), 'utf8');
  const BUILD = readFileSync(path.join(NATIVE, 'scripts', 'build.js'), 'utf8');

  it('binding.gyp compiles ONE source per platform, from an empty default', () => {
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
    expect(mac).toContain('-framework QuartzCore');
    expect(mac).toMatch(/"CLANG_ENABLE_OBJC_ARC":\s*"YES"/);
    expect(mac).toMatch(/"MACOSX_DEPLOYMENT_TARGET":\s*"11\.0"/);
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
    expect(IDX).toMatch(/prebuilds.*\$\{process\.platform\}-\$\{arch\}/);
    expect(BUILD).toMatch(/'prebuilds', `\$\{process\.platform\}-\$\{arch\}`/);
    expect(BUILD).toMatch(/process\.platform !== 'win32' && process\.platform !== 'darwin'/);
  });

  it('the platform gate is a SWITCH, not a win32 test', () => {
    for (const src of [IDX, BD_SRC]) {
      expect(src).toMatch(/const SUPPORTED_PLATFORM = IS_WIN \|\| IS_MAC;/);
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code).not.toMatch(/if \(!IS_WIN[\s)]/);
    }
  });
});

describe('Electron vibrancy and the native path are mutually exclusive', () => {
  it('_setStripVib refuses in ONE place, not at each of its seven call sites', () => {
    const fn = WM_SRC.slice(WM_SRC.indexOf('function _setStripVib('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    const stmts = body.split('\n').filter((l) => /^\s{2}\S/.test(l) && !/^\s*\/\//.test(l));
    expect(stmts[0]).toMatch(/backdrop\.isNativeShape\(win\)/);
    expect(body).toMatch(/return;/);
  });

  it('the guard machinery is gated but NOT yet deleted', () => {
    expect(WM_SRC).toContain('_hardResetStripVibrancy');
    expect(WM_SRC).toContain('_vibDirty');
  });
});

describe('an interrupted morph resumes correctly on both engines', () => {
  it('the frame-0 drop is gated on the engine, never on process.platform', () => {
    const run = WM_SRC.slice(WM_SRC.indexOf('function _runMercury('));
    const head = run.slice(0, run.indexOf('backdrop.animateShape'));
    expect(head).toMatch(/backdrop\.capabilities\(\)\.requiresFrameAtZero/);
    expect(head).toMatch(/const _dropZero = spec\.resume && !/);
    expect(head.replace(/\/\/[^\n]*/g, '')).not.toMatch(/process\.platform/);
  });

  it('capabilities() is exported and falsey-safe with no engine', () => {
    delete require.cache[require.resolve(BACKDROP_JS)];
    const bd = require(BACKDROP_JS);
    expect(typeof bd.capabilities).toBe('function');
    const caps = bd.capabilities();
    expect(caps).toBeTypeOf('object');
    expect(caps.requiresFrameAtZero).toBeFalsy();
    delete require.cache[require.resolve(BACKDROP_JS)];
  });
});

describe('the composition backdrop is attached on every supported platform', () => {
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
    const wca = enclosing(WM_SRC, '    _applyWcaForViewMode = () => {');
    expect(wca.some((g) => /IS_WIN_GLASS|process\.platform === "win32"/.test(g))).toBe(true);
    const rts = WM_SRC.slice(WM_SRC.indexOf('win.once("ready-to-show"'));
    const body = rts.slice(0, rts.indexOf('_wcaGuard'));
    expect(body.indexOf('_attachBackdrop()')).toBeLessThan(body.indexOf("startsWith('win')"));
  });

  it('_applyWcaForViewMode is reachable from the platform-neutral handler', () => {
    const decl = WM_SRC.indexOf('let _applyWcaForViewMode');
    expect(decl).toBeGreaterThan(-1);
    expect(WM_SRC).not.toMatch(/const _applyWcaForViewMode/);
    const uses = [...WM_SRC.matchAll(/_applyWcaForViewMode\(\)/g)].map((m) => m.index);
    expect(uses.length).toBeGreaterThanOrEqual(3);
    for (const u of uses) expect(u).toBeGreaterThan(decl);
  });

  it('detach is reachable off win32 too', () => {
    for (const g of enclosing(WM_SRC, 'backdrop.detach(win)')) {
      expect(g).not.toMatch(/process\.platform === "win32"/);
    }
  });
});

describe('a declared rung ignores the reported measurement entirely', () => {
  const geo = require(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'));
  const WINDOW = { x: 570, y: 686, width: 300, height: 130 };
  const shapeFor = (r) => {
    const known = !!(r && r.rung && geo.RUNGS[r.rung]);
    const rung = known ? r.rung : 'bar';
    const capW = Math.max(0, Math.round(WINDOW.width) - 8);
    const capH = Math.max(0, Math.round(WINDOW.height) - 8);
    const measured = known && geo.isMeasuredRung(rung);
    const declaredH = (geo.RUNGS[rung] || {}).h || 46;
    const useH = measured && geo.measuresHeight(rung);
    const tooTall = measured && r.h > declaredH * 3;
    const plausibleH = !useH || (r.h >= declaredH / 2 && r.h <= declaredH * 3);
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
    expect(shapeFor({ rung: 'notify', w: 9999, h: 9999 }).h).toBeLessThan(WINDOW.height);
  });
});

describe('surface-state refuses to report a mid-morph measurement', () => {
  const SS = readFileSync(path.join(DESKTOP, 'surface-state.js'), 'utf8');

  it('reportSize bails while the body says morphing or expanded', () => {
    const fn = SS.slice(SS.indexOf('function reportSize()'));
    const body = fn.slice(0, fn.indexOf('\n  }'));
    expect(body).toMatch(/qm-morphing/);
    expect(body).toMatch(/qm-expanded/);
    expect(body.indexOf('qm-morphing')).toBeLessThan(body.indexOf('offsetWidth'));
  });

  it('a refused report is RETRIED, not dropped', () => {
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

describe('setMaterial defaults a tint on Windows', () => {
  const SRC = readFileSync(BACKDROP_JS, 'utf8');

  it('injects GLASS_TINT, gated on IS_WIN and skipped for material:none', () => {
    const fn = SRC.slice(SRC.indexOf('function setMaterial(win, material)'),
                         SRC.indexOf("return _call('setMaterial'"));
    expect(fn).toMatch(/IS_WIN/);
    expect(fn).toMatch(/o\.material !== 'none'/);
    expect(fn).toMatch(/o\.tint === undefined/);
    expect(fn).toMatch(/o\.tint = _glassTint/);
    expect(SRC).toMatch(/let _glassTint = Object\.freeze\(/);
    expect(SRC).toMatch(/\{ r: 24, g: 20, b: 20, a: 0\.349 \}/);
    expect(SRC, 'the strip-only default is gone').not.toMatch(/\{ r: 10, g: 10, b: 14, a: 0\.62 \}/);
  });

  it('is overridable at runtime without a rebuild', () => {
    expect(SRC).toMatch(/QM_GLASS_TINT/);
    expect(SRC).toMatch(/function _tintFromEnv\(\)/);
  });

  it('the native side re-applies the tint on every setMaterial, not just attach', () => {
    const cpp = readFileSync(path.join(DESKTOP, 'native', 'qm-backdrop', 'src', 'backdrop.cpp'), 'utf8');
    const setMat = cpp.slice(cpp.indexOf('Napi::Value SetMaterial'));
    expect(setMat.slice(0, 600)).toMatch(/ReadTint\(/);
    expect(setMat.slice(0, 600)).toMatch(/ApplyTint\(/);
  });
});
