import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── Permission-coach regression suite (the "drag QuickMind into the list" bar) ─
//
// macOS grants with no prompt API (Accessibility, Screen Recording, Full Disk
// Access) send the user into System Settings to hand-add the app. The coach bar
// (lib/permissionCoach.js + permission-coach.html) floats over the pane with a
// draggable app chip — a native file drag of the .app bundle, which every TCC
// list accepts as "add this app" — then polls the grant and flips to a success
// toast. Popup-style consents (mic, Automation, Speech) must never show it.
//
// Same source-shape approach as window-morph.test.js: the module needs live
// `electron` at call time, so each test pins the structure of a decision that
// was deliberate, phrased so reverting it fails while reformatting does not.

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

const coachSrc   = read('lib', 'permissionCoach.js');
const coachSq    = squeeze(stripComments(coachSrc));
const coachHtml  = read('permission-coach.html');
const preloadSrc = read('preload-permission-coach.js');
const authSrc    = read('ipc', 'auth.js');
const authSq     = squeeze(stripComments(authSrc));
const guardSrc   = read('lib', 'permissionGuard.js');

describe('permission coach — scope', () => {
  it('coaches exactly the manual-add grants, never the popup-style ones', () => {
    // The COACH map is the whitelist: Accessibility, Screen Recording, Full
    // Disk Access. Mic / Automation / Speech are real OS popups — a coach bar
    // over those would teach users to drag when a dialog is already up.
    expect(coachSq).toContain('accessibility:{');
    expect(coachSq).toContain('screen:{');
    expect(coachSq).toContain('fullDisk:{');
    expect(coachSq).not.toContain('microphone:{');
    expect(coachSq).not.toContain('automation:{');
    // Unknown kinds are a silent no-op — the map gate, not a throw.
    const show = squeeze(fnSource(coachSrc, 'showPermissionCoach'));
    expect(show).toContain('if(!spec)return;');
    expect(show).toContain("if(process.platform!=='darwin')return;");
    // Already granted → nothing to coach.
    expect(show).toContain('if(spec.granted())return;');
  });

  it('polls with no-prompt status reads only — showing the bar can never trigger a consent', () => {
    expect(coachSq).toContain('isTrustedAccessibilityClient(false)');
    expect(coachSq).not.toContain('isTrustedAccessibilityClient(true)');
    expect(coachSq).toContain("getMediaAccessStatus('screen')");
    expect(coachSq).not.toContain('askForMediaAccess');
  });
});

describe('permission coach — the drag is the app bundle', () => {
  it('hands System Settings a native file drag of the RESPONSIBLE bundle', () => {
    // The renderer cancels its HTML5 drag and main starts the real one:
    // startDrag with the resolved target bundle. Dropping a .app on a TCC
    // list adds it.
    expect(coachSq).toContain('startDrag({file:_target||_ownBundlePath(),icon:_dragIcon()})');
    // Own bundle derived from execPath…
    expect(coachSrc).toContain('.app)\\/Contents\\/MacOS\\/');
    // …but dev runs are TCC-attributed to the app that spawned the terminal
    // (VS Code, Terminal) — the responsible-process rule. Dragging the
    // Electron bundle in adds a row whose toggle governs nothing ("I am
    // testing with VS Code, the permissions don't match"). Packaged builds
    // never walk; dev prefers the responsible ancestor and falls back to the
    // own bundle (double-clicked dev Electron IS the identity).
    const tgt = squeeze(fnSource(coachSrc, '_targetBundlePath'));
    expect(tgt).toContain("if(require('electron').app.isPackaged)return_ownBundlePath();");
    expect(tgt).toContain('return_responsibleBundlePath()||_ownBundlePath();');
    // The chip says what the Settings row will say: the bundle's DISPLAY
    // name (the patched dev Electron displays as "QuickMind", never
    // "Electron"), and wears the target's real icon.
    const nameFn = squeeze(fnSource(coachSrc, '_displayNameFor'));
    expect(nameFn).toContain("'CFBundleDisplayName'");
    // …through the verified macOS resolver, never app.getFileIcon: on macOS
    // that answers for the file's content TYPE, so for any .app it is the
    // generic application icon (a VS Code grant wore a white square here).
    expect(coachSq).toContain('resolveMacAppIcon(target)');
    expect(coachSq).not.toContain('getFileIcon(');
    // The answer is kept only for the target it was asked for; a later
    // _prepTarget must not be overwritten by a slow earlier lookup.
    expect(coachSq).toContain('target!==_target)return;');
  });

  it('our own bundle uses the icon we ship, never a LaunchServices lookup', () => {
    // A freshly installed, unsigned build is not registered with
    // LaunchServices the first time it runs — precisely when this bar exists
    // to be seen — and an unregistered bundle resolves to the system's
    // stand-in. We ship the icon; read it directly.
    //
    // The lookup survives only for the dev case, where the grant lands on some
    // OTHER app (VS Code, Terminal) whose icon we cannot know.
    const prep = squeeze(fnSource(coachSrc, '_prepTarget'));
    const iOwn = prep.indexOf('if(_target===_ownBundlePath())');
    const iLookup = prep.indexOf('resolveMacAppIcon(');
    expect(iOwn, 'own-bundle branch must exist').toBeGreaterThan(-1);
    expect(iLookup, 'the lookup must come AFTER it').toBeGreaterThan(iOwn);
    const ownBranch = prep.slice(iOwn, iLookup);
    // The shipped file, read directly — the company's own icon in a company's
    // app (lib/brand.js appImage, ADR 0037), QuickMind's dock icon otherwise.
    expect(ownBranch).toContain("appImage(path.join(__dirname,'..','assets','icons','dock-icon.png'))");
    expect(ownBranch).toContain('nativeImage.createFromPath(own)');
    // It must RETURN — falling through would re-enter the lookup it exists to skip.
    expect(ownBranch).toContain('return;');
    // The same asset backs the page's pre-load <img>, so there is no flicker.
    expect(coachHtml).toContain('src="assets/icons/dock-icon.png"');
  });

  it("no macOS getFileIcon asks for size:'large' — that IS the NOTREACHED", () => {
    // THE CRASH, found on the fourth attempt. Pressing "give permissions" on a
    // fresh install killed the packaged app every time:
    //
    //     [FATAL:check.cc(361)] Check failed: false.
    //     Triggered by Thread: 7  ThreadPoolForegroundWorker
    //
    // Chromium's icon_loader_mac.mm maps only SMALL and NORMAL to a pixel
    // size; anything else hits `default: NOTREACHED()`. That switch runs in
    // IconLoader::ReadIcon on a BLOCKING TASK RUNNER — a thread-pool worker.
    //
    // Off-thread is why it hid for so long. The trap fires asynchronously, so
    // it lands wherever the main thread has got to: once 1ms after "creating
    // window" (indistinguishable from the BrowserWindow constructor), once
    // 29ms after "preparing target" (indistinguishable from a screen lookup).
    // Three main-thread diagnoses, all wrong. The tell was in the crash
    // reports all along: the faulting thread was the SAME
    // ThreadPoolForegroundWorker stack every time while the main thread's
    // stack changed run to run.
    //
    // Windows has a different IconLoader that handles 'large' fine, so this
    // only pins files that can execute on darwin. (Since 2026-10-25 none of
    // these files calls getFileIcon on a macOS path at all — it answers for
    // the file's TYPE there — so this is a guard against the call coming back.)
    const macFiles = [
      ['lib', 'permissionCoach.js'],
      ['lib', 'focusTracker.js'],
      ['lib', 'macCapture.js'],
    ];
    for (const f of macFiles) {
      const src = squeeze(stripComments(readFileSync(path.resolve(DESKTOP, ...f), 'utf8')));
      const calls = src.match(/getFileIcon\([^)]*\{[^}]*\}/g) || [];
      for (const c of calls) {
        expect(c, `${f.join('/')} must not request size:'large' (NOTREACHED on macOS)`).not.toContain("size:'large'");
      }
    }
  });

  it('the crash fuse spans the whole flow, not just the constructor', () => {
    // The first fuse armed immediately before `new BrowserWindow` and cleared
    // immediately after — and never caught the crash, because the crash was on
    // a background thread and landed after that clear had already run.
    //
    // So: arm on entry, and only clear after the bar has stayed up for a
    // settle window. Anything that kills the app inside that window, on any
    // thread, leaves the marker behind and the coach stands down next launch.
    const build = squeeze(fnSource(coachSrc, '_build'));
    // Fuse is checked and armed BEFORE any of the risky work.
    const iCheck = build.indexOf('_fuseTripped()');
    const iArm = build.indexOf('_armFuse(');
    const iPrep = build.indexOf('_prepTarget()');
    const iCtor = build.indexOf('newBrowserWindow(');
    expect(iCheck).toBeGreaterThan(-1);
    expect(iArm).toBeGreaterThan(iCheck);
    expect(iPrep, 'the icon load must be INSIDE the fuse').toBeGreaterThan(iArm);
    expect(iCtor).toBeGreaterThan(iArm);
    // A tripped fuse bails out rather than merely warning.
    expect(build.slice(iCheck, iArm)).toContain('return;');
    // The clear is deferred, never immediate: NOTHING between arming the fuse
    // and the settle timer may clear it, or the fuse is back to covering only
    // the constructor and misses the background-thread crash again.
    expect(build).toContain('_fuseSettle=setTimeout(()=>{_fuseSettle=null;_clearFuse();}');
    const iSettle = build.indexOf('_fuseSettle=setTimeout(');
    expect(build.slice(iArm, iSettle).includes('_clearFuse()'),
      'no clear may run between arming and the settle timer').toBe(false);
    // Exactly two clears past that point: the settle timer, and the grant —
    // which is stronger evidence of survival than the timer is. See the
    // "grant itself clears the fuse" test below.
    expect((build.match(/_clearFuse\(\)/g) || []).length).toBe(2);
    // Surviving to a dismissal also disarms it.
    expect(squeeze(fnSource(coachSrc, 'hidePermissionCoach'))).toContain('_clearFuse()');
  });

  it('a fuse from a different build clears itself instead of suppressing the bar', () => {
    // A fuse means "THIS BUILD kills the app here", not "this app is cursed".
    // Installing a new build is exactly the moment that stops being true, so a
    // marker left by an older version must not silently disable the bar in a
    // fixed one — that reads as a second, phantom failure and sends you
    // hunting a bug you already fixed.
    const armed = squeeze(fnSource(coachSrc, '_armFuse'));
    const tripped = squeeze(fnSource(coachSrc, '_fuseTripped'));
    expect(armed, 'the fuse records the build that armed it').toContain('_appVersion()');
    expect(tripped).toContain("if(ver!==_appVersion())");
    expect(tripped.slice(tripped.indexOf('if(ver!==_appVersion())'))).toContain('_clearFuse();');
    expect(tripped.slice(tripped.indexOf('if(ver!==_appVersion())'))).toContain('returnnull;');
  });

  it('a clean quit inside the settle window does not count as a crash', () => {
    // THE BAR DISABLED ITSELF BY WORKING. Screen Recording is bound at process
    // start, so granting it ends with the user pressing Restart — seconds after
    // the bar appeared, inside FUSE_SETTLE_MS. The quit left the marker behind
    // and every later attempt stood down, for the life of that install:
    //   1.0.960|screen: settling after show @ 2026-09-04T19:17:58.544Z
    // A SIGTRAP cannot run a before-quit handler; a quit always can. So a
    // pending settle at quit time is survival, not a crash.
    const wire = squeeze(fnSource(coachSrc, '_wireIpc'));
    expect(wire, 'before-quit is hooked').toContain("app.on('before-quit'");
    expect(wire, 'only when a settle is still pending').toContain('if(_fuseSettle)');
    expect(wire).toContain('_clearFuse();');
  });

  it('the grant itself clears the fuse — not the toast 4.5s later', () => {
    // The grant is the moment the bar is proven to have worked with the app
    // still alive. Deferring the clear to the auto-close put the whole restart
    // (the only way a Screen Recording grant reaches the app) back inside the
    // armed window.
    const poll = coachSq.slice(coachSq.indexOf('if(!spec.granted())return;'));
    const iClear = poll.indexOf('_clearFuse();');
    const iToast = poll.indexOf('_sendState(true);');
    expect(iClear, 'the fuse clears on the grant').toBeGreaterThan(-1);
    expect(iClear, 'before the success toast, not after the auto-close').toBeLessThan(iToast);
  });

  it('a freshly created window waits for did-finish-load before it is revealed', () => {
    // `loadFile()` is ASYNCHRONOUS — it queues the navigation and returns, and
    // on a first load `isLoading()` can still read false in that same tick.
    // Trusting it took the immediate-reveal branch and showed a page that had
    // not loaded: _sendState() fired before the preload had registered its
    // listener, the card never got its content, and a transparent 620x196
    // window was shown containing nothing. An invisible bar, from code that
    // logged "shown".
    //
    // isLoading() is only meaningful on the retarget path, where the page is
    // already up.
    const build = squeeze(fnSource(coachSrc, '_build'));
    expect(build).toContain("if(_freshWindow){_freshWindow=false;w.webContents.once('did-finish-load',reveal);}");
    expect(build).toContain("elseif(w.webContents.isLoading())w.webContents.once('did-finish-load',reveal);");
    // The flag is set where the window is actually created, next to loadFile.
    const iFresh = build.indexOf('_freshWindow=true');
    const iLoad = build.indexOf('loadFile(');
    expect(iFresh).toBeGreaterThan(-1);
    expect(iLoad).toBeGreaterThan(iFresh);
    // And "shown" reports real geometry, so an invisible bar and an off-screen
    // one are distinguishable in a log.
    expect(build).toContain('w.getBounds()');
    expect(build).toContain('visible=${w.isVisible()}');
  });

  it('the bar parks under the System Settings window, not the screen centre', () => {
    // Bottom-centre OF THE DISPLAY is a long diagonal from a Settings window
    // sitting left of centre — "it's happening at the center of the screen...
    // it needs to be at the bottom of the settings section". Centred on the
    // Settings window and just below it makes the drag a short push upward.
    const place = squeeze(fnSource(coachSrc, '_place'));
    // Anchored branch first, screen-relative fallback second.
    const iAnchor = place.indexOf('if(_anchor){');
    const iElse = place.indexOf('}else{');
    expect(iAnchor).toBeGreaterThan(-1);
    expect(iElse).toBeGreaterThan(iAnchor);
    expect(place.slice(iAnchor, iElse)).toContain('_anchor.x+(_anchor.w-w)/2');
    expect(place.slice(iAnchor, iElse)).toContain('_anchor.y+_anchor.h+12');
    // Never off the work area, whichever branch ran.
    expect(place).toContain('Math.max(wa.x+8,Math.min(x,wa.x+wa.width-w-8))');
    expect(place).toContain('Math.max(wa.y+8,Math.min(y,wa.y+wa.height-h-8))');
  });

  it('the window probe needs no TCC grant and cannot crash the app', () => {
    // This runs DURING the flow whose whole premise is that we hold no grants,
    // so the lookup must not need one. CGWindowList reports owner name and
    // bounds unprivileged (only titles and contents are gated), which makes it
    // the only usable option — Accessibility and Apple Events both require
    // permission, and asking for one permission to ask for another is a circle.
    //
    // And it runs OUT OF PROCESS on purpose: a wrong FFI signature is a
    // segfault in main, a wrong osascript is an exit code. After four
    // consecutive crashes in this flow, a probe that cannot take the app down
    // is worth more than the milliseconds FFI would save.
    const probe = squeeze(stripComments(readFileSync(path.resolve(DESKTOP, 'lib', 'macWindowProbe.js'), 'utf8')));
    expect(probe).toContain('CGWindowListCopyWindowInfo');
    expect(probe).toContain("execFile('/usr/bin/osascript'");
    expect(probe, 'no shell — argv array only, so nothing can be reinterpreted').not.toContain('exec(`');
    expect(probe).toContain('timeout:2500');
    // Every failure path must hand back null rather than throw into the caller.
    expect(probe).toContain('if(err){finish(null);return;}');
    expect(probe).toContain("catch{finish(null);}");
    // Desktop-layer windows and tiny helper panels are not the main window.
    expect(probe).toContain('w.kCGWindowLayer!==0');
    expect(probe).toContain('area<minArea');
    // squeeze() eats spaces inside string literals too, hence the run-together
    // names here — both spellings matter: the app was renamed in macOS 13.
    expect(probe).toContain("['SystemSettings','SystemPreferences']");
  });

  it('grants this process cannot observe offer a restart instead of a dead poll', () => {
    // macOS binds Screen Recording and Full Disk Access at PROCESS START. Drop
    // the app into the list and getMediaAccessStatus keeps saying 'denied' for
    // the life of the process — so the poll never flips, the success toast
    // never shows, and the onboarding card still says "Grant access": "when i
    // do drag and drop something, it doesnt actually allow the permission. it
    // still asks me to grant permission again."
    //
    // No amount of polling fixes that. Restarting does.
    const coach = squeeze(stripComments(coachSrc));
    expect(coach, 'screen needs a relaunch').toMatch(/screen:\{label:_screenPaneName\(\),relaunch:true/);
    expect(coach, 'full disk needs a relaunch').toMatch(/fullDisk:\{label:'FullDiskAccess',relaunch:true/);
    // Accessibility updates live, so it must NOT claim to need one.
    const acc = coach.slice(coach.indexOf('accessibility:{'), coach.indexOf('screen:{'));
    expect(acc).not.toContain('relaunch:true');
    // The flag reaches the page, and the page acts on it.
    expect(squeeze(fnSource(coachSrc, '_sendState'))).toContain('relaunch:!!COACH[_kind].relaunch');
    const html = squeeze(stripComments(coachHtml));
    expect(html).toContain("classList.toggle('needs-relaunch',!!s.relaunch)");
    expect(html).toContain('window.permCoach.restart()');
    // quit(), never exit(): before-quit stamps the session clean, and a hard
    // exit reads as a crash and trips the backdrop's unclean-shutdown breaker.
    const restart = coach.slice(coach.indexOf("ipcMain.on('perm-coach-restart'"));
    expect(restart.slice(0, 400)).toContain('app.relaunch();app.quit();');
    expect(restart.slice(0, 400)).not.toContain('app.exit(');
  });

  it('the frame tracks the card — transparent is not click-through', () => {
    // Spare height above the card would sit invisibly over System Settings and
    // swallow the clicks meant for it, so the window is sized to its content
    // and the taller restart layout gets a taller frame. _place re-applies it
    // because one window serves every kind.
    const coach = squeeze(stripComments(coachSrc));
    expect(coach).toContain('constCOACH_H=196');
    expect(coach).toContain('constCOACH_H_RELAUNCH=272');
    expect(squeeze(fnSource(coachSrc, '_cardHeight')))
      .toContain('COACH[kind].relaunch)?COACH_H_RELAUNCH:COACH_H');
    const place = squeeze(fnSource(coachSrc, '_place'));
    const iSize = place.indexOf('win.setSize(COACH_W,_cardHeight(_kind))');
    const iMeasure = place.indexOf('win.getSize()');
    expect(iSize, 'resize before measuring').toBeGreaterThan(-1);
    expect(iMeasure).toBeGreaterThan(iSize);
  });

  it('the page cancels the HTML5 drag and delegates to main', () => {
    const html = squeeze(stripComments(coachHtml));
    const drag = html.slice(html.indexOf("addEventListener('dragstart'"));
    expect(drag.slice(0, 200)).toContain('e.preventDefault()');
    expect(drag.slice(0, 200)).toContain('window.permCoach.startDrag()');
    expect(coachHtml).toMatch(/id="dragChip"\s+draggable="true"/);
  });
});

describe('permission coach — window discipline', () => {
  it('is pure presentation: never focusable, never in the taskbar, isolated preload', () => {
    // The window work lives in _build — showPermissionCoach defers to it so the
    // BrowserWindow is never constructed in the same tick as the caller's
    // shell.openExternal (see the deferral comment there).
    const show = squeeze(fnSource(coachSrc, '_build'));
    expect(show).toContain('focusable:false');
    expect(show).toContain('skipTaskbar:true');
    // NON-ACTIVATING PANEL: a plain window's mousedown activates the app,
    // raising every QuickMind window over the System Settings pane the user
    // is dragging into ("the main app comes on top and blocks me"). The
    // nonactivating NSPanel mask (type:'panel', same as the strip) takes the
    // click and the drag without activating anything.
    expect(show).toContain("...(process.platform==='darwin'?{type:'panel',visualEffectState:'active'}:{})");
    expect(show).toContain('contextIsolation:true');
    expect(show).toContain("preload:path.join(__dirname,'..','preload-permission-coach.js')");
    expect(show).toContain("loadFile(path.join(__dirname,'..','permission-coach.html'))");
  });

  it('the window is built from the mini strip\'s proven option set', () => {
    // Not the fix — the crash was elsewhere entirely — but keep it. Three
    // wrong diagnoses in a row all landed on this constructor, and it is now a
    // VERBATIM COPY of the mini strip's option set (a set that demonstrably
    // constructs), with every coach-specific difference applied afterwards as
    // its own guarded, breadcrumbed call. `movable:false` is the whole of that
    // difference today. Keeping the shapes identical means a future window
    // problem here is a real difference, not a coincidence of divergence.
    const build = squeeze(fnSource(coachSrc, '_build'));
    const ctor = build.slice(build.indexOf('newBrowserWindow('), build.indexOf('console.log(`[coach]${kind}:windowcreated'));
    expect(ctor.length).toBeGreaterThan(50);
    expect(ctor, 'movable must not be set in the constructor').not.toContain('movable');
    expect(build).toContain("_step('movable:false',()=>_win.setMovable(false))");
  });

  it('every frameless NSPanel disables the window buttons', () => {
    // Hygiene, not the fix. A crash report from this flow put the main thread
    // inside AppKit building the window's standard buttons:
    //     -[NSThemeFrame _updateButtons] → newZoomButton
    //     +[_NSThemeZoomWidget zoomWidgetInView:withButtonID:action:]
    // and `minimizable`/`maximizable` DEFAULT TO TRUE, so a frameless
    // non-activating NSPanel was asking AppKit for buttons it cannot have.
    // Setting them false did NOT stop the coach trapping (the next build still
    // died inside the constructor) — but asking for an impossible button is
    // wrong regardless, and all three of the app's NSPanels should agree.
    //
    // This pins all three, so a fourth panel added without them fails here
    // rather than in the field.
    const panels = [
      ['lib', 'permissionCoach.js'],
      ['lib', 'windowManager.js'],
      ['lib', 'contextPickerWindow.js'],   // the + menu (ipc/contextPicker.js builds it from here)
      ['ipc', 'magicDot.js'],   // QuickDot — the one that was NOT a panel, and
                                // therefore the one that stole focus on macOS
      // `ipc/notifyBud.js` was here while the shade was a companion window. It
      // no longer opens one — the strip itself grows — so there is no panel of
      // its own left to discipline.
    ];
    for (const f of panels) {
      const src = squeeze(stripComments(readFileSync(path.resolve(DESKTOP, ...f), 'utf8')));
      expect(src, `${f.join('/')} declares a type:'panel' window`).toContain("type:'panel'");
      expect(src, `${f.join('/')} must set maximizable:false`).toContain('maximizable:false');
      expect(src, `${f.join('/')} must set minimizable:false`).toContain('minimizable:false');
    }
    expect(coachSq).toContain('minimizable:false');
    expect(coachSq).toContain('maximizable:false');
  });

  it('Settings panes open via /usr/bin/open, never shell.openExternal', () => {
    // THE PACKAGED-BUILD CRASH. Clicking "give permissions" on a fresh install
    // trapped the whole app:
    //     [FATAL:check.cc(361)] Check failed: false.   ← Chromium NOTREACHED()
    // shell.openExternal routes the URL through Chromium's own scheme handling
    // before LaunchServices sees it, and `x-apple.systempreferences:` (an
    // Apple-private scheme, with a dot in it) reached a path Chromium asserts
    // is unreachable. NOTREACHED is a hard trap — no exception to catch.
    // /usr/bin/open is LaunchServices' own front door, in a separate process,
    // so a failure is an exit code rather than a dead app.
    // Comments are stripped throughout: every file here EXPLAINS why it is not
    // openExternal, and that prose must not satisfy its own assertion.
    const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/[ \t]\/\/[^\n]*/g, '');
    const pane = code(readFileSync(path.resolve(DESKTOP, 'lib', 'settingsPane.js'), 'utf8'));
    expect(pane).toMatch(/execFile\('\/usr\/bin\/open', \[url\]/);
    expect(pane).not.toMatch(/openExternal/);
    // …and NOTHING may open that scheme through Electron again.
    for (const f of [['ipc', 'auth.js'], ['lib', 'permissionGuard.js'], ['lib', 'permissionCoach.js']]) {
      const src = code(readFileSync(path.resolve(DESKTOP, ...f), 'utf8'));
      expect(src, `${f.join('/')} must not openExternal an x-apple scheme`)
        .not.toMatch(/openExternal\([^)]*x-apple/);
    }
  });

  it('NEVER builds the window in the caller\'s tick — the packaged-build SIGTRAP', () => {
    // Every caller fires `shell.openExternal('x-apple.systempreferences:…')`
    // (unawaited) and then calls showPermissionCoach in the same synchronous
    // block. openExternal hands off to LaunchServices, which does a SYNCHRONOUS
    // XPC round trip to launch System Settings; constructing a BrowserWindow
    // behind it put AppKit into -[NSWindow _commonInitFrame:…] while that
    // cross-process open was still in flight, and the packaged app died with
    //   EXC_BREAKPOINT (SIGTRAP) … brk 0        ← a Chromium CHECK
    //   Thread 0 CrBrowserMain: -[NSWindow _commonInitFrame:styleMask:…]
    //   Thread 1 launchservices.open-queue: xpc_…with_reply_sync
    // So the build is deferred off this turn of the run loop.
    const show = squeeze(fnSource(coachSrc, 'showPermissionCoach'));
    expect(show).toContain('_openTimer=setTimeout(');
    expect(show).toContain('_build(kind,spec)');
    // showPermissionCoach itself must construct NOTHING.
    expect(show).not.toContain('newBrowserWindow');
    expect(show).not.toContain('_prepTarget()');
    // The deferred build re-checks: the user may have granted it, or asked for
    // a different pane, while we waited.
    expect(show).toContain('if(_kind!==kind)return;');
    expect(show).toContain('if(spec.granted())return;');
    // …and hiding cancels a build that is scheduled but not yet created, or the
    // bar pops up seconds after being dismissed.
    expect(squeeze(fnSource(coachSrc, '_stopTimers'))).toContain('clearTimeout(_openTimer);_openTimer=null;');
  });

  it('all-workspaces is asserted AFTER setAlwaysOnTop — the collectionBehavior reset invariant', () => {
    // Same rule as the anchor grid overlay: setAlwaysOnTop resets
    // NSWindow.collectionBehavior, so ending on it strands the bar off any
    // fullscreen Space System Settings might be sharing.
    const show = squeeze(fnSource(coachSrc, '_build'));
    expect(show.lastIndexOf('setAlwaysOnTop')).toBeLessThan(show.lastIndexOf('setVisibleOnAllWorkspaces'));
  });

  it('the grant flips the bar to its success toast and it bows out on its own', () => {
    const show = squeeze(fnSource(coachSrc, '_build'));
    expect(show).toContain('_sendState(true)');
    expect(show).toContain('_autoClose=setTimeout(()=>hidePermissionCoach()');
    // The success copy is the Alter pattern the design mimics.
    expect(coachHtml).toContain('You can close System Settings.');
    expect(coachHtml).toContain('Drag to the list above');
  });
});

describe('permission coach — wiring', () => {
  it('every manual-add path shows the coach after opening its pane', () => {
    // The three request handlers…
    expect(authSq).toContain("showPermissionCoach('accessibility')");
    expect(authSq).toContain("showPermissionCoach('screen')");
    expect(authSq).toContain("showPermissionCoach('fullDisk')");
    // …the generic pane opener maps manual-add panes (and ONLY those) to kinds…
    expect(authSq).toContain("Privacy_Accessibility:'accessibility'");
    expect(authSq).toContain("Privacy_ScreenCapture:'screen'");
    expect(authSq).toContain("Privacy_AllFiles:'fullDisk'");
    // The Full Disk deep link must use the REAL anchor: Privacy_AllFiles.
    // 'Privacy_AllFilesAccess' is not an anchor — macOS silently opens the
    // Privacy & Security ROOT, stranding the user (and the coach bar) with
    // no list to drag into.
    expect(authSq).toContain("openPrivacyPane('Privacy_AllFiles')");
    expect(authSq).not.toContain('Privacy_AllFilesAccess');
    expect(authSq).not.toContain("Privacy_Microphone:'");
    // …and the JIT explainer's "Open System Settings" follows through too
    // (showPermissionCoach itself drops popup-style kinds like microphone).
    expect(squeeze(stripComments(guardSrc))).toContain('showPermissionCoach(kind)');
  });

  it('the mic prompt path stays coach-free — the OS dialog is the UX there', () => {
    const mic = authSq.slice(authSq.indexOf('request-mic-permission'), authSq.indexOf('request-accessibility-permission'));
    expect(mic).not.toContain('showPermissionCoach');
  });

  it('every restart goes through the dev-safe relaunch helper', () => {
    // Bare app.relaunch() in an unpackaged run (`electron .`) respawns the
    // BARE Electron welcome window instead of QuickMind — the relative app
    // argument doesn't survive the respawn. Field-hit by onboarding's
    // "Quit & Reopen" after an Accessibility grant. lib/relaunch.js passes
    // the app path absolutely in dev; packaged stays plain app.relaunch().
    const r = squeeze(stripComments(read('lib', 'relaunch.js')));
    expect(r).toContain('if(app.isPackaged)app.relaunch();');
    expect(r).toContain('app.relaunch({args:[app.getAppPath(),...process.argv.slice(2)]})');
    expect(authSq).toContain("require('../lib/relaunch').relaunchApp()");
    expect(authSq).not.toContain('app.relaunch()');
    const wm = squeeze(stripComments(read('lib', 'windowManager.js')));
    expect(wm).toContain("require('./relaunch').relaunchApp()");
    expect(wm).not.toContain('app.relaunch()');
  });

  it("macOS's OWN Quit & Reopen boots QuickMind in dev — the default_app shim", () => {
    // The OS grant dialog relaunches the BUNDLE via LaunchServices with no
    // arguments — no argv or env survives, so lib/relaunch.js never runs and
    // the stock default app showed the Electron welcome window. The fix lives
    // inside the bundle: patch-electron-icon.js swaps default_app.asar for a
    // shim that boots QuickMind on a bare launch, while an explicit app path
    // argument still wins (normal `electron .` runs are untouched, including
    // process.defaultApp / app.isPackaged semantics).
    const patch = squeeze(stripComments(read('scripts', 'patch-electron-icon.js')));
    expect(patch).toContain("'default_app.asar'");
    expect(patch).toContain('qm-dev-shim');
    // Shim behavior: explicit path arg first, QuickMind as the bare fallback.
    expect(patch).toContain('consttarget=takePathArg()||QUICKMIND;');
    // The stock welcome app is backed up once, and the write is idempotent —
    // rewriting an unchanged bundle every start would void TCC grants forever
    // (the same invariant as the icon patch above it).
    expect(patch).toContain("fs.copyFileSync(asarPath,asarPath+'.orig')");
    expect(patch).toContain('cur.equals(want)');
    // Dock label: NSRunningApplication.localizedName prefers the LOCALIZED
    // InfoPlist.strings over Info.plist (and LaunchServices caches names per
    // bundle id across every Electron checkout on the machine) — without the
    // override the Dock says "Electron" no matter what Info.plist holds. The
    // Dock restart flushes its own label cache, gated on a real change.
    expect(patch).toContain("'InfoPlist.strings'");
    expect(patch).toContain('CFBundleDisplayName="QuickMind";');
    expect(patch).toContain("execSync('killallDock')");
    // The EXECUTABLE must stay "Electron" — app.isPackaged is computed
    // NATIVELY from the executable basename, so a renamed binary read as a
    // packaged build in dev: auto-updater armed, the crash breaker
    // force-disabled the glass engine after two Ctrl+Cs, userData moved.
    // The step RESTORES a bundle the earlier version left renamed.
    expect(patch).toContain('fs.renameSync(renamedBin,electronBin)');
    expect(patch).toContain('CFBundleExecutableElectron');
    expect(patch).toContain("'Electron.app/Contents/MacOS/Electron'");
    expect(patch).toContain('process.defaultApp=true;');
    // The bundle id goes dev-unique (LaunchServices caches ONE display name
    // per bundle id across every Electron checkout), helpers re-prefixed…
    expect(patch).toContain("'com.quickmind.dev'");
    expect(patch).toContain('setId(plist);');
    expect(patch).toContain("entry.endsWith('.app')");
    // …and the REAL Dock-label culprit: a PINNED tile stores its label in
    // com.apple.dock.plist at pin time and never re-derives it — bundle
    // patches can't reach it. The stored label is rewritten (cfprefsd
    // restarted first, or its cache flushes the stale copy back).
    expect(patch).toContain('persistent-apps');
    expect(patch).toContain('file-label');
    expect(patch).toContain("url.includes('node_modules/electron/dist/Electron.app')");
    expect(patch).toContain("execSync('killallcfprefsd')");
  });

  it('the bar names the pane the way this macOS does', () => {
    // macOS 15 (Darwin 24) renamed the pane "Screen & System Audio Recording".
    // A bar that says "Screen Recording" sends the user looking for a row that
    // is not there.
    expect(coachSq).toContain("if(major>=24)return'Screen&SystemAudioRecording';");
    expect(coachSq).toContain("return'ScreenRecording';");
    expect(coachSq).toContain('label:_screenPaneName(),');
  });

  it('the preload bridge exposes exactly the three coach calls', () => {
    const p = squeeze(stripComments(preloadSrc));
    expect(p).toContain("contextBridge.exposeInMainWorld('permCoach',");
    expect(p).toContain("onState:(cb)=>ipcRenderer.on('perm-coach-state'");
    expect(p).toContain("startDrag:()=>ipcRenderer.send('perm-coach-drag')");
    expect(p).toContain("close:()=>ipcRenderer.send('perm-coach-close')");
  });
});

// ── MEETINGS: THE FAR END NEEDS A GRANT WITH NO PROMPT ───────────────────────
//
// Screen & System Audio Recording is what lets the meeting hear the other
// participants, and macOS has no dialog for it. Record used to show an
// explainer with an "Open System Settings" button and then start mic-only in
// silence — the transcript had one side and the summary read as wrong. Now the
// pre-flight opens the pane with the drag-to-grant bar directly, the meeting
// still starts, and every surface is told it is mic-only.
describe('permission coach — meetings', () => {
  const meetingSq = squeeze(stripComments(read('ipc', 'meeting.js')));
  const guardSq   = squeeze(stripComments(guardSrc));
  const localSq   = squeeze(stripComments(read('lib', 'localMeetingStream.js')));
  const overlaySq = squeeze(stripComments(read('src', 'overlay', 'meetings.js')));
  const stripSq   = squeeze(stripComments(read('src', 'strip', 'app-context.js')));
  const preloadSq = squeeze(stripComments(read('preload.js')));
  const stripPreSq = squeeze(stripComments(read('preload-strip.js')));

  it('the Record pre-flight coaches the screen grant instead of a dialog, and never blocks on it', () => {
    expect(meetingSq).toContain("if(status('screen')!=='granted'){_micOnly=true;_micOnlyCoached=coach('screen');}");
    // The mic gate stays a hard stop; the far-end gate does not.
    expect(meetingSq).toContain("if(!guard('microphone')){");
    expect(meetingSq).not.toContain("guard('screen')");
  });

  it('coach() is manual-add only, once per boot, and opens the pane before the bar', () => {
    expect(guardSq).toContain("constCOACH_KINDS=newSet(['screen','accessibility']);");
    expect(guardSq).toContain("if(process.platform!=='darwin'||!COACH_KINDS.has(kind))returnfalse;");
    const show = squeeze(fnSource(guardSrc, '_showCoach'));
    expect(show).toContain('if(_promptedThisBoot.has(kind)){');
    expect(show.indexOf('openPrivacyPane(PROMPTS[kind].pane)')).toBeLessThan(show.indexOf('showPermissionCoach(kind)'));
    expect(guardSq).toContain('module.exports={guard,status,explain,coach};');
  });

  it('a capture that fails despite a granted status coaches too — the stale-TCC-row case', () => {
    // The Swift helper reports `degraded: no-system-audio`; the stream module
    // raises it once per reason, and main opens the pane + bar (once per boot).
    expect(localSq).toContain("this._onDegraded=typeofopts.onDegraded==='function'?opts.onDegraded:null;");
    expect(localSq).toContain('if(this._onDegraded){try{this._onDegraded(msg.degraded);}');
    expect(meetingSq).toContain('onDegraded:_onDegraded,');
    expect(meetingSq).toContain("if(reason!=='no-system-audio')return;");
    expect(meetingSq).toContain("coached=require('../lib/permissionGuard').coach('screen');");
  });

  it('every surface learns the meeting is mic-only, once, and only the Record window may raise a dialog', () => {
    expect(meetingSq).toContain('if(_micOnlyTold)return;_micOnlyTold=true;');
    expect(meetingSq).toContain("state.sendToWindow(w,'meeting:degraded',{...payload,owner});");
    expect(meetingSq).toContain("if(_micOnly)_tellMicOnly('screen-not-granted',_micOnlyCoached);");
    expect(preloadSq).toContain("onMeetingDegraded:(cb)=>ipcRenderer.on('meeting:degraded'");
    expect(stripPreSq).toContain("constonMeetingDegraded=(cb)=>ipcRenderer.on('meeting:degraded'");
    expect(stripPreSq).toContain("requestScreenRecordingPermission:()=>ipcRenderer.invoke('request-screen-recording-permission')");
    // Overlay: banner always; dialog only for the owner, and only when the
    // pane + bar are not already on screen.
    expect(overlaySq).toContain("const notice=$('lmNotice');if(notice)notice.hidden=false;".replace(/\s+/g, ''));
    expect(overlaySq).toContain('if(!data.owner||data.coached)return;');
    expect(overlaySq).toContain("confirmText:'OpenSystemSettings'");
    // Strip: no live page, so the dialog is all it has — same two guards.
    expect(stripSq).toContain('if(!data.owner||data.coached)return;');
    expect(stripSq).toContain('window.stripAPI.requestScreenRecordingPermission();');
    // The banner is part of the live page's reset, so it never leaks into the
    // next meeting.
    expect(overlaySq).toContain("constnotice=$('lmNotice');if(notice)notice.hidden=true;");
    expect(read('overlay.html')).toContain('id="lmNotice"');
  });
});
