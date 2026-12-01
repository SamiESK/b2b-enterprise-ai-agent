// Harness for the macOS vibrancy spike. Deliberately minimal — it exists to
// isolate ONE question from QuickMind's real window management, so a negative
// result can't be blamed on our own chrome, click-through tracking, or morph
// engine.
//
// Run:  npm run build && npm run spike      (from desktop/native/vibrancy-spike)
//
// Everything is reported to stdout AND pushed into the controls window, so a
// screenshot of the controls plus the terminal output is a complete result.

'use strict';

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const os = require('os');

// THE FRAMES COME FROM THE REAL MODULE, not a hand-typed copy.
// lib/surfaceGeometry.js has zero requires and zero module state, so it loads
// straight into the harness. Animating a hand-typed table would prove nothing
// about the data the app will actually send — including whether the easing
// convention survives the conversion, which is one of the things this spike is
// here to settle.
const sg = require('../../../lib/surfaceGeometry.js');

let spike = null;
let loadError = null;
try {
  spike = require('../build/Release/vibrancy_spike.node');
} catch (e) {
  loadError = e.message;
}

// STALE-BINARY GUARD. The harness JS reloads from disk on every launch; the
// compiled .node does not. Pulling a change to spike.mm and forgetting to
// rebuild presents as "the feature silently does nothing", which is
// indistinguishable from the experiment failing — and cost the Windows spike a
// full round of debugging exactly that way. Name the missing exports instead.
const REQUIRED = ['attach', 'useVibrancy', 'paintMagenta', 'maskMode', 'setShape',
                  'animateShape', 'probe', 'blockMain', 'reassert', 'rebuild',
                  'diagnostics', 'detach'];
if (spike) {
  const missing = REQUIRED.filter((fn) => typeof spike[fn] !== 'function');
  if (missing.length) {
    loadError = `STALE BINARY — missing: ${missing.join(', ')}. Run: npm run build`;
    console.error(`\n[spike] ${loadError}\n`);
  }
}

let win = null;       // the window under test — the effect view is inserted here
let controls = null;  // separate, so it can never be occluded by the material

// The test window is FIXED SIZE. That is the entire premise: if this works, the
// real app's window stops moving too. The one exception is the explicit resize
// button, which exists because `resizable:false` would otherwise leave the
// autoresizingMask failure mode unexercised — the same way DPI != 100% went
// untested on Windows until it bit.
const W = 900;
const H = 640;
const X = 80;
const Y = 90;

// ── the real Mercury table, for both directions ────────────────────────────
// The pill is bottom-centred in the window with the same 8px pad the app uses,
// so the geometry is the app's geometry and not a convenient fiction.
function mercury(mode) {
  const PILL = { x: X + (W - 132) / 2, y: Y + H - 46 - sg.COLLAPSED_PAD, w: 132, h: 46 };
  const PANEL = { x: X, y: Y, w: W, h: H };
  const from = mode === 'collapse' ? PANEL : PILL;
  const to = mode === 'collapse' ? PILL : PANEL;
  const stage = sg.morphStageRect(from, to, { x: 0, y: 0, width: 1920, height: 1080 });
  return sg.mercuryKeyframes(from, to, {
    stage,
    mode,
    fromRadius: mode === 'collapse' ? sg.RUNG_RADIUS.panel : sg.RUNG_RADIUS.pill,
    toRadius: mode === 'collapse' ? sg.RUNG_RADIUS.pill : sg.RUNG_RADIUS.panel,
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: W,
    height: H,
    x: X,
    y: Y,
    frame: false,
    // transparent:true is the condition under test. Chromium's own layer must be
    // genuinely alpha-transparent for a sibling view BELOW it to be visible at
    // all. Three of the four transparency gates are here; the fourth (no opaque
    // root element) is index.html's job.
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    // NO PRELOAD, no IPC surface. The subject window is only ever looked at.
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  win.loadFile(path.join(__dirname, 'index.html'));

  // Controls live in their OWN window. acrylic-spike put them inside the test
  // window on its first run, and the moment the visual covered the page the
  // buttons went with it — you could run the experiment exactly once and then
  // had to restart to try anything else. Not a style choice.
  //
  // 780 tall rather than the Windows spike's 520: the mac probe matrix is
  // materially larger (five mask modes plus the app-hazard row).
  controls = new BrowserWindow({
    width: 560,
    height: 780,
    x: X + W + 20,
    y: Y,
    title: 'vibrancy spike controls',
    backgroundColor: '#0f0f14',
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  controls.loadFile(path.join(__dirname, 'controls.html'));
  controls.webContents.on('did-finish-load', () => {
    controls.webContents.send('env', {
      loadError,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      os: os.release(),
      jsArch: process.arch,
      addonArch: (() => {
        try { return spike ? (spike.diagnostics().addonArch || '?') : '?'; } catch { return '?'; }
      })(),
      W, H,
    });
  });
  controls.on('closed', () => { controls = null; app.quit(); });

  // 'closed', NEVER 'close'. A close can be prevented (the app uses
  // hide-on-close for its overlay surfaces) and tearing down there would leave a
  // re-shown window permanently glassless.
  win.once('closed', () => {
    win = null;
    try { if (spike) spike.detach(); } catch { /* the views are already gone */ }
  });
  // acrylic-spike shipped a detach() that nothing ever called, and that gap was
  // a known hole. Close it here.
  app.once('will-quit', () => { try { if (spike) spike.detach(); } catch {} });
}

function report(label, result) {
  console.log(`\n[spike] ${label}:`);
  console.log(JSON.stringify(result, null, 2));
  if (controls && !controls.isDestroyed()) controls.webContents.send('result', { label, result });
  return result;
}

function guard(action) {
  if (!spike) return { ok: false, failedStep: 'addon not built', reason: loadError };
  const missing = REQUIRED.filter((fn) => typeof spike[fn] !== 'function');
  if (missing.length) return { ok: false, failedStep: 'STALE BINARY', reason: `missing: ${missing.join(', ')}` };
  return null;
}

// A SEPARATE, QUIET CHANNEL for the slider. It fires on every `input` event and
// would bury everything else in the log — but FAILURE is never quiet. Swallowing
// errors here is why a dead slider looked identical to a working slider that
// wasn't rounding anything.
ipcMain.handle('radius', (_e, radius) => {
  const bad = guard();
  if (bad) return report('radius', bad);
  let r;
  try {
    r = spike.setShape({ x: 0, y: 0, w: W, h: H, radius });
  } catch (e) {
    return report('radius', { ok: false, failedStep: 'threw', reason: e.message });
  }
  if (!r || r.ok !== true) report('radius', r);
  return r;
});

// async because the two measurement actions ('measure', 'block-proof') sample
// across a live morph. ipcMain.handle awaits the returned promise, so the
// controls window gets the finished table rather than a pending value.
ipcMain.handle('spike', async (_e, action, arg) => {
  const bad = guard();
  if (bad) return report(action, bad);
  try {
    switch (action) {
      // ── row 1: attach ────────────────────────────────────────────────────
      case 'attach-below':
        // The interesting case: the subview slot below Chromium's content view.
        return report('1. attach (below)', spike.attach(win.getNativeWindowHandle(), { above: false }));
      case 'attach-above':
        // The CONTROL, and the direct twin of the Windows `attach topmost`
        // button. This should HIDE the marker. If `1` and `1b` look identical,
        // the ordering parameter is not actually controlling z-order and the
        // result is worthless whichever way it fell.
        return report('1b. attach ABOVE (NSWindowAbove)', spike.attach(win.getNativeWindowHandle(), { above: true }));
      case 'detach':
        return report('detach', spike.detach());

      // ── row 2: material ──────────────────────────────────────────────────
      case 'mat-hud':
        return report('2. behindWindow + HUD', spike.useVibrancy({ material: 'hud', blending: 'behindWindow', state: 'active', appearance: 'dark' }));
      case 'mat-within':
        // Expected to render essentially NOTHING: withinWindow samples in-window
        // content drawn behind the view, and we are the bottom-most subview so
        // there is nothing to sample. Exposed as a button precisely so "nearly
        // clear" has a known cause.
        return report('2b. withinWindow', spike.useVibrancy({ material: 'hud', blending: 'withinWindow', state: 'active', appearance: 'dark' }));
      case 'mat-underwindow':
        return report('2c. underWindowBackground', spike.useVibrancy({ material: 'underWindowBackground', blending: 'behindWindow', state: 'active', appearance: 'dark' }));
      case 'mat-sidebar':
        return report('2d. sidebar', spike.useVibrancy({ material: 'sidebar', blending: 'behindWindow', state: 'active', appearance: 'dark' }));
      case 'magenta':
        // Back to the flat colour. Easier to judge z-order against than blur,
        // which can be mistaken for the desktop showing through.
        return report('back to magenta (no material)', spike.paintMagenta());

      // ── row 3: THE CENTRAL PROBE ─────────────────────────────────────────
      case 'mask-layer':
        return report('3. layer.mask on the effect view', spike.maskMode('layerMask'));
      case 'mask-corner':
        return report('3b. cornerRadius + masksToBounds (CONTROL)', spike.maskMode('cornerRadius'));
      case 'mask-container':
        return report('3c. layer.mask on the CONTAINER', spike.maskMode('containerMask'));
      case 'mask-image':
        return report('3d. maskImage (documented, unanimatable)', spike.maskMode('maskImage'));
      case 'mask-none':
        return report('3e. no mask', spike.maskMode('none'));

      // ── row 4: shape ─────────────────────────────────────────────────────
      case 'shape-full':
        return report(`4. full bleed, radius ${arg}`, spike.setShape({ x: 0, y: 0, w: W, h: H, radius: arg }));
      case 'shape-pill':
        return report('4b. the collapsed pill (132x46, stadium)', spike.setShape({
          x: (W - 132) / 2, y: H - 46 - sg.COLLAPSED_PAD, w: 132, h: 46, radius: 999,
        }));
      case 'shape-asym':
        // THE Y-FLIP ORACLE. A symmetric full-bleed rect looks perfect even with
        // the flip inverted; only an asymmetric, off-centre rect can tell you
        // whether ToAppKit is right. It should hug the TOP-LEFT of the window.
        return report('4c. asymmetric top-left 300x160 (Y-FLIP ORACLE — must hug the TOP-left)',
          spike.setShape({ x: 24, y: 24, w: 300, h: 160, radius: 24 }));
      case 'shape-bottom':
        return report('4d. asymmetric BOTTOM-left 300x160', spike.setShape({ x: 24, y: H - 160 - 24, w: 300, h: 160, radius: 24 }));

      // ── row 5: the morph ─────────────────────────────────────────────────
      case 'mercury-expand': {
        const k = mercury('expand');
        return report('5. Mercury expand (REAL table)', spike.animateShape({ frames: k.glass, ms: k.ms }));
      }
      case 'mercury-collapse': {
        const k = mercury('collapse');
        return report('5b. Mercury collapse (REAL table)', spike.animateShape({ frames: k.glass, ms: k.ms }));
      }
      case 'mercury-slow': {
        const k = mercury('expand');
        // 1000ms ON PURPOSE. 620ms is fast enough to HIDE a single-frame snap
        // back to the start at the very end — the removedOnCompletion trap.
        // Watch the last frame of this one specifically.
        return report('5e. Mercury expand at 1000ms (watch the LAST FRAME)',
          spike.animateShape({ frames: k.glass, ms: 1000 }));
      }
      case 'resume-drop': {
        // Windows resumes an interrupted morph by OMITTING the frame at 0 — with
        // no start key frame the compositor animates from the property's CURRENT
        // value. CA has no documented equivalent, and the native side rejects it
        // outright. This button proves that rejection is real rather than
        // theoretical, and the rejection message IS the finding.
        const k = mercury('expand');
        return report('5c. resume by DROPPING frame 0 (expected to be REFUSED — that is the finding)',
          spike.animateShape({ frames: k.glass.slice(1), ms: 380 }));
      }
      case 'resume-rebuild': {
        // The mechanism the repo already built for exactly this: reconstruct
        // where the clip got to and send it as a real frame at 0.
        const k = mercury('expand');
        const mid = sg.mercuryAt(k.frames, 0.4);
        const tail = k.glass.filter((f) => f.at > 0.4);
        const frames = [{ at: 0, x: mid.x, y: mid.y, w: mid.w, h: mid.h, radius: mid.radius }]
          .concat(tail.map((f, i) => ({ ...f, at: i === tail.length - 1 ? 1 : (f.at - 0.4) / 0.6 })));
        return report('5d. resume with a RECONSTRUCTED frame 0 (via mercuryAt)',
          spike.animateShape({ frames, ms: 380 }));
      }
      // ── THE MEASUREMENT. animateShape can only report what it SUBMITTED;
      // this is what turns that into a number. Fires a real Mercury expand and
      // samples the PRESENTATION layer 8 times across the 620ms, so the answer
      // to "did it actually move?" is a table rather than an impression.
      //
      // Read the w/h/radius columns: they must climb from the pill to the panel
      // and the `radius` column is the one that settles whether CALayer's corner
      // radius animates where Windows' refused. If `live` never diverges from
      // `model`, nothing is running and `submittedProps` was telling you nothing.
      case 'measure': {
        const k = mercury('expand');
        // Start from the pill so there is somewhere to travel from.
        spike.setShape({ x: k.glass[0].x, y: k.glass[0].y, w: k.glass[0].w, h: k.glass[0].h, radius: k.glass[0].radius });
        const started = spike.animateShape({ frames: k.glass, ms: k.ms });
        if (!started || started.ok !== true) return report('MEASURE — animateShape refused', started);
        const samples = [];
        const t0 = Date.now();
        await new Promise((resolve) => {
          let n = 0;
          const tick = setInterval(() => {
            const p = spike.probe();
            samples.push({
              tMs: Date.now() - t0,
              live: p.live, model: p.model,
              running: (p.runningAnimations || []).length,
              hasPresentation: p.hasPresentation,
            });
            if (++n >= 8) { clearInterval(tick); resolve(); }
          }, Math.round(k.ms / 8));
        });
        const moved = samples.some((s) => s.live && s.model
          && (Math.abs(s.live.w - s.model.w) > 1 || Math.abs(s.live.h - s.model.h) > 1));
        const radiusMoved = new Set(samples.map((s) => s.live && Math.round(s.live.cornerRadius))).size > 1;
        return report('★ MEASURE — did it actually move?', {
          ok: true,
          verdict: moved
            ? 'MOVED — the presentation layer diverged from the model, so the animation is really running'
            : 'DID NOT MOVE — live matched model at every sample. submittedProps was meaningless.',
          cornerRadiusAnimates: radiusMoved
            ? 'YES — CALayer.cornerRadius animates (Windows RectangleClip REFUSED this)'
            : 'NO — the radius never changed; same limitation as Windows',
          samples,
        });
      }
      // Prove the render server owns it: fire a morph, then freeze the main
      // thread. If the glass keeps moving while everything JS is wedged, nothing
      // in our process is driving it — which is the entire economic case.
      case 'block-proof': {
        const k = mercury('expand');
        spike.setShape({ x: k.glass[0].x, y: k.glass[0].y, w: k.glass[0].w, h: k.glass[0].h, radius: k.glass[0].radius });
        const started = spike.animateShape({ frames: k.glass, ms: 1600 });
        if (!started || started.ok !== true) return report('BLOCK PROOF — animateShape refused', started);
        // Let it get going, then wedge the main thread for most of the remainder.
        await new Promise((r) => setTimeout(r, 200));
        const blocked = spike.blockMain(900);
        return report('★ BLOCK PROOF — watch the glass DURING the freeze', {
          ok: true,
          ...blocked,
          question: 'Did the glass keep morphing while the main thread was frozen? YES = the render server owns it. NO = it is main-thread work in a CAAnimation costume.',
        });
      }
      case 'probe':
        return report('probe() — live vs model', spike.probe());
      case 'block':
        return report('blockMain(400)', spike.blockMain(400));

      case 'lopsided': {
        // ★ ISOLATION TEST — the only way to settle the timingFunctions
        // DIRECTION. Three frames over 1000ms: the first segment is a hard
        // ease-in, the second is linear, and the two halves move visibly
        // different distances. The operator reports WHICH segment accelerated.
        //
        // Under the CA/CSS convention (easing governs the segment STARTING at
        // its frame) the shift `timingFunctions[i] = easingOf(frames[i+1])`
        // means the `ease-in` declared on the MIDDLE frame governs the FIRST
        // segment — so the first half should accelerate. If the second half
        // accelerates instead, the shift is backwards.
        return report('★ 3-frame LOPSIDED easing (which segment accelerates?)', spike.animateShape({
          ms: 1000,
          frames: [
            { at: 0,   x: 20,  y: 20, w: 160, h: 120, radius: 16 },
            { at: 0.5, x: 300, y: 20, w: 160, h: 120, radius: 16, easing: 'ease-in' },
            { at: 1,   x: 700, y: 20, w: 160, h: 120, radius: 16, easing: 'linear' },
          ],
        }));
      }
      case 'radius-only': {
        // ★ ISOLATION TEST — drives cornerRadius ALONE through animateShape's
        // keyframe path, which is entirely separate code from setShape's radius
        // write. bounds.size/position are known to work (that is what makes
        // expand visible), so: lands rounded -> the radius path is fine and
        // setShape has its own bug; lands square -> CA is refusing the property,
        // and THAT is the real finding (it is what Windows did).
        return report('★ radius-only keyframes (0 -> 120 -> 8, box never moves)', spike.animateShape({
          ms: 1400,
          frames: [
            { at: 0,   x: 300, y: 240, w: 300, h: 240, radius: 0 },
            { at: 0.5, x: 300, y: 240, w: 300, h: 240, radius: 120 },
            { at: 1,   x: 300, y: 240, w: 300, h: 240, radius: 8 },
          ],
        }));
      }

      // ── row 6: the app's real hazards ────────────────────────────────────
      case 'focusable-off': win.setFocusable(false); return report('6. setFocusable(false)', spike.reassert());
      case 'focusable-on':  win.setFocusable(true);  return report('6. setFocusable(true)', spike.reassert());
      case 'opacity-half':  win.setOpacity(0.5);     return report('6b. setOpacity(0.5)', spike.diagnostics());
      case 'opacity-full':  win.setOpacity(1);       return report('6b. setOpacity(1)', spike.diagnostics());
      case 'resize-big':
        win.setBounds({ x: X, y: Y, width: 1200, height: 800 });
        return report('6c. resize 1200x800 (autoresizingMask)', spike.reassert());
      case 'resize-small':
        win.setBounds({ x: X, y: Y, width: W, height: H });
        return report('6c. resize back to 900x640', spike.reassert());
      case 'evib-on':
        // Expected to be INCOMPATIBLE: Electron's setVibrancy installs its own
        // UNMASKED full-rect effect view. Proving that here makes the
        // mutual-exclusion gate in windowManager a measured requirement rather
        // than a precaution.
        win.setVibrancy('hud');
        return report("6d. Electron setVibrancy('hud') — expected to add an UNMASKED full-rect view", spike.diagnostics());
      case 'evib-off':
        win.setVibrancy(null);
        return report('6d. Electron setVibrancy(null)', spike.diagnostics());
      case 'state-follows':
        return report('6e. state = follows (expect desaturated on a non-key window)',
          spike.useVibrancy({ material: 'hud', blending: 'behindWindow', state: 'follows', appearance: 'dark' }));
      case 'appearance-light':
        return report('6f. appearance = light', spike.useVibrancy({ material: 'hud', blending: 'behindWindow', state: 'active', appearance: 'light' }));
      case 'reassert':
        return report('reassert()', spike.reassert());
      case 'rebuild':
        return report('rebuild()', spike.rebuild());
      case 'diagnostics':
        return report('diagnostics()', spike.diagnostics());
      case 'churn': {
        // Attach/detach x100 and a look at RSS. Button clicks never find
        // ARC/CF-lifecycle bugs; load profiles do.
        const before = process.memoryUsage().rss;
        let last = null;
        for (let i = 0; i < 100; i++) {
          last = spike.attach(win.getNativeWindowHandle(), { above: false });
          if (!last || last.ok !== true) return report(`churn FAILED at iteration ${i}`, last);
          spike.detach();
        }
        spike.attach(win.getNativeWindowHandle(), { above: false });
        const after = process.memoryUsage().rss;
        return report('attach/detach x100', {
          ok: true,
          rssBeforeMB: +(before / 1048576).toFixed(1),
          rssAfterMB: +(after / 1048576).toFixed(1),
          deltaMB: +((after - before) / 1048576).toFixed(1),
          note: 'a few MB of jitter is normal; tens of MB is a leak',
        });
      }
      case 'frames-dump': {
        // What the native module is actually being handed. If the morph looks
        // wrong, check this BEFORE suspecting Core Animation.
        const k = mercury(arg === 'collapse' ? 'collapse' : 'expand');
        return report(`frames dump (${arg || 'expand'})`, {
          ok: true, ms: k.ms, easing: k.easing, stage: k.stage, glass: k.glass,
        });
      }
      default:
        return report(action, { ok: false, failedStep: 'unknown action', reason: action });
    }
  } catch (e) {
    return report(action, { ok: false, failedStep: 'threw', reason: e.message, stack: e.stack });
  }
});

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
