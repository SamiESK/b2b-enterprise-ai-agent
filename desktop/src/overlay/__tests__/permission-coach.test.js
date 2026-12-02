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

const coachSrc   = read('lib', 'permissionCoach.js');
const coachSq    = squeeze(stripComments(coachSrc));
const coachHtml  = read('permission-coach.html');
const preloadSrc = read('preload-permission-coach.js');
const authSrc    = read('ipc', 'auth.js');
const authSq     = squeeze(stripComments(authSrc));
const guardSrc   = read('lib', 'permissionGuard.js');

describe('permission coach — scope', () => {
  it('coaches exactly the manual-add grants, never the popup-style ones', () => {
    expect(coachSq).toContain('accessibility:{');
    expect(coachSq).toContain('screen:{');
    expect(coachSq).toContain('fullDisk:{');
    expect(coachSq).not.toContain('microphone:{');
    expect(coachSq).not.toContain('automation:{');
    const show = squeeze(fnSource(coachSrc, 'showPermissionCoach'));
    expect(show).toContain('if(!spec)return;');
    expect(show).toContain("if(process.platform!=='darwin')return;");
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
    expect(coachSq).toContain('startDrag({file:_target||_ownBundlePath(),icon:_dragIcon()})');
    expect(coachSrc).toContain('.app)\\/Contents\\/MacOS\\/');
    const tgt = squeeze(fnSource(coachSrc, '_targetBundlePath'));
    expect(tgt).toContain("if(require('electron').app.isPackaged)return_ownBundlePath();");
    expect(tgt).toContain('return_responsibleBundlePath()||_ownBundlePath();');
    const nameFn = squeeze(fnSource(coachSrc, '_displayNameFor'));
    expect(nameFn).toContain("'CFBundleDisplayName'");
    expect(coachSq).toContain('resolveMacAppIcon(target)');
    expect(coachSq).not.toContain('getFileIcon(');
    expect(coachSq).toContain('target!==_target)return;');
  });

  it('our own bundle uses the icon we ship, never a LaunchServices lookup', () => {
    const prep = squeeze(fnSource(coachSrc, '_prepTarget'));
    const iOwn = prep.indexOf('if(_target===_ownBundlePath())');
    const iLookup = prep.indexOf('resolveMacAppIcon(');
    expect(iOwn, 'own-bundle branch must exist').toBeGreaterThan(-1);
    expect(iLookup, 'the lookup must come AFTER it').toBeGreaterThan(iOwn);
    const ownBranch = prep.slice(iOwn, iLookup);
    expect(ownBranch).toContain("appImage(path.join(__dirname,'..','assets','icons','dock-icon.png'))");
    expect(ownBranch).toContain('nativeImage.createFromPath(own)');
    expect(ownBranch).toContain('return;');
    expect(coachHtml).toContain('src="assets/icons/dock-icon.png"');
  });

  it("no macOS getFileIcon asks for size:'large' — that IS the NOTREACHED", () => {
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
    const build = squeeze(fnSource(coachSrc, '_build'));
    const iCheck = build.indexOf('_fuseTripped()');
    const iArm = build.indexOf('_armFuse(');
    const iPrep = build.indexOf('_prepTarget()');
    const iCtor = build.indexOf('newBrowserWindow(');
    expect(iCheck).toBeGreaterThan(-1);
    expect(iArm).toBeGreaterThan(iCheck);
    expect(iPrep, 'the icon load must be INSIDE the fuse').toBeGreaterThan(iArm);
    expect(iCtor).toBeGreaterThan(iArm);
    expect(build.slice(iCheck, iArm)).toContain('return;');
    expect(build).toContain('_fuseSettle=setTimeout(()=>{_fuseSettle=null;_clearFuse();}');
    const iSettle = build.indexOf('_fuseSettle=setTimeout(');
    expect(build.slice(iArm, iSettle).includes('_clearFuse()'),
      'no clear may run between arming and the settle timer').toBe(false);
    expect((build.match(/_clearFuse\(\)/g) || []).length).toBe(2);
    expect(squeeze(fnSource(coachSrc, 'hidePermissionCoach'))).toContain('_clearFuse()');
  });

  it('a fuse from a different build clears itself instead of suppressing the bar', () => {
    const armed = squeeze(fnSource(coachSrc, '_armFuse'));
    const tripped = squeeze(fnSource(coachSrc, '_fuseTripped'));
    expect(armed, 'the fuse records the build that armed it').toContain('_appVersion()');
    expect(tripped).toContain("if(ver!==_appVersion())");
    expect(tripped.slice(tripped.indexOf('if(ver!==_appVersion())'))).toContain('_clearFuse();');
    expect(tripped.slice(tripped.indexOf('if(ver!==_appVersion())'))).toContain('returnnull;');
  });

  it('a clean quit inside the settle window does not count as a crash', () => {
    const wire = squeeze(fnSource(coachSrc, '_wireIpc'));
    expect(wire, 'before-quit is hooked').toContain("app.on('before-quit'");
    expect(wire, 'only when a settle is still pending').toContain('if(_fuseSettle)');
    expect(wire).toContain('_clearFuse();');
  });

  it('the grant itself clears the fuse — not the toast 4.5s later', () => {
    const poll = coachSq.slice(coachSq.indexOf('if(!spec.granted())return;'));
    const iClear = poll.indexOf('_clearFuse();');
    const iToast = poll.indexOf('_sendState(true);');
    expect(iClear, 'the fuse clears on the grant').toBeGreaterThan(-1);
    expect(iClear, 'before the success toast, not after the auto-close').toBeLessThan(iToast);
  });

  it('a freshly created window waits for did-finish-load before it is revealed', () => {
    const build = squeeze(fnSource(coachSrc, '_build'));
    expect(build).toContain("if(_freshWindow){_freshWindow=false;w.webContents.once('did-finish-load',reveal);}");
    expect(build).toContain("elseif(w.webContents.isLoading())w.webContents.once('did-finish-load',reveal);");
    const iFresh = build.indexOf('_freshWindow=true');
    const iLoad = build.indexOf('loadFile(');
    expect(iFresh).toBeGreaterThan(-1);
    expect(iLoad).toBeGreaterThan(iFresh);
    expect(build).toContain('w.getBounds()');
    expect(build).toContain('visible=${w.isVisible()}');
  });

  it('the bar parks under the System Settings window, not the screen centre', () => {
    const place = squeeze(fnSource(coachSrc, '_place'));
    const iAnchor = place.indexOf('if(_anchor){');
    const iElse = place.indexOf('}else{');
    expect(iAnchor).toBeGreaterThan(-1);
    expect(iElse).toBeGreaterThan(iAnchor);
    expect(place.slice(iAnchor, iElse)).toContain('_anchor.x+(_anchor.w-w)/2');
    expect(place.slice(iAnchor, iElse)).toContain('_anchor.y+_anchor.h+12');
    expect(place).toContain('Math.max(wa.x+8,Math.min(x,wa.x+wa.width-w-8))');
    expect(place).toContain('Math.max(wa.y+8,Math.min(y,wa.y+wa.height-h-8))');
  });

  it('the window probe needs no TCC grant and cannot crash the app', () => {
    const probe = squeeze(stripComments(readFileSync(path.resolve(DESKTOP, 'lib', 'macWindowProbe.js'), 'utf8')));
    expect(probe).toContain('CGWindowListCopyWindowInfo');
    expect(probe).toContain("execFile('/usr/bin/osascript'");
    expect(probe, 'no shell — argv array only, so nothing can be reinterpreted').not.toContain('exec(`');
    expect(probe).toContain('timeout:2500');
    expect(probe).toContain('if(err){finish(null);return;}');
    expect(probe).toContain("catch{finish(null);}");
    expect(probe).toContain('w.kCGWindowLayer!==0');
    expect(probe).toContain('area<minArea');
    expect(probe).toContain("['SystemSettings','SystemPreferences']");
  });

  it('grants this process cannot observe offer a restart instead of a dead poll', () => {
    const coach = squeeze(stripComments(coachSrc));
    expect(coach, 'screen needs a relaunch').toMatch(/screen:\{label:_screenPaneName\(\),relaunch:true/);
    expect(coach, 'full disk needs a relaunch').toMatch(/fullDisk:\{label:'FullDiskAccess',relaunch:true/);
    const acc = coach.slice(coach.indexOf('accessibility:{'), coach.indexOf('screen:{'));
    expect(acc).not.toContain('relaunch:true');
    expect(squeeze(fnSource(coachSrc, '_sendState'))).toContain('relaunch:!!COACH[_kind].relaunch');
    const html = squeeze(stripComments(coachHtml));
    expect(html).toContain("classList.toggle('needs-relaunch',!!s.relaunch)");
    expect(html).toContain('window.permCoach.restart()');
    const restart = coach.slice(coach.indexOf("ipcMain.on('perm-coach-restart'"));
    expect(restart.slice(0, 400)).toContain('app.relaunch();app.quit();');
    expect(restart.slice(0, 400)).not.toContain('app.exit(');
  });

  it('the frame tracks the card — transparent is not click-through', () => {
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
    const show = squeeze(fnSource(coachSrc, '_build'));
    expect(show).toContain('focusable:false');
    expect(show).toContain('skipTaskbar:true');
    expect(show).toContain("...(process.platform==='darwin'?{type:'panel',visualEffectState:'active'}:{})");
    expect(show).toContain('contextIsolation:true');
    expect(show).toContain("preload:path.join(__dirname,'..','preload-permission-coach.js')");
    expect(show).toContain("loadFile(path.join(__dirname,'..','permission-coach.html'))");
  });

  it('the window is built from the mini strip\'s proven option set', () => {
    const build = squeeze(fnSource(coachSrc, '_build'));
    const ctor = build.slice(build.indexOf('newBrowserWindow('), build.indexOf('console.log(`[coach]${kind}:windowcreated'));
    expect(ctor.length).toBeGreaterThan(50);
    expect(ctor, 'movable must not be set in the constructor').not.toContain('movable');
    expect(build).toContain("_step('movable:false',()=>_win.setMovable(false))");
  });

  it('every frameless NSPanel disables the window buttons', () => {
    const panels = [
      ['lib', 'permissionCoach.js'],
      ['lib', 'windowManager.js'],
      ['lib', 'contextPickerWindow.js'],
      ['ipc', 'magicDot.js'],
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
    const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/[ \t]\/\/[^\n]*/g, '');
    const pane = code(readFileSync(path.resolve(DESKTOP, 'lib', 'settingsPane.js'), 'utf8'));
    expect(pane).toMatch(/execFile\('\/usr\/bin\/open', \[url\]/);
    expect(pane).not.toMatch(/openExternal/);
    for (const f of [['ipc', 'auth.js'], ['lib', 'permissionGuard.js'], ['lib', 'permissionCoach.js']]) {
      const src = code(readFileSync(path.resolve(DESKTOP, ...f), 'utf8'));
      expect(src, `${f.join('/')} must not openExternal an x-apple scheme`)
        .not.toMatch(/openExternal\([^)]*x-apple/);
    }
  });

  it('NEVER builds the window in the caller\'s tick — the packaged-build SIGTRAP', () => {
    const show = squeeze(fnSource(coachSrc, 'showPermissionCoach'));
    expect(show).toContain('_openTimer=setTimeout(');
    expect(show).toContain('_build(kind,spec)');
    expect(show).not.toContain('newBrowserWindow');
    expect(show).not.toContain('_prepTarget()');
    expect(show).toContain('if(_kind!==kind)return;');
    expect(show).toContain('if(spec.granted())return;');
    expect(squeeze(fnSource(coachSrc, '_stopTimers'))).toContain('clearTimeout(_openTimer);_openTimer=null;');
  });

  it('all-workspaces is asserted AFTER setAlwaysOnTop — the collectionBehavior reset invariant', () => {
    const show = squeeze(fnSource(coachSrc, '_build'));
    expect(show.lastIndexOf('setAlwaysOnTop')).toBeLessThan(show.lastIndexOf('setVisibleOnAllWorkspaces'));
  });

  it('the grant flips the bar to its success toast and it bows out on its own', () => {
    const show = squeeze(fnSource(coachSrc, '_build'));
    expect(show).toContain('_sendState(true)');
    expect(show).toContain('_autoClose=setTimeout(()=>hidePermissionCoach()');
    expect(coachHtml).toContain('You can close System Settings.');
    expect(coachHtml).toContain('Drag to the list above');
  });
});

describe('permission coach — wiring', () => {
  it('every manual-add path shows the coach after opening its pane', () => {
    expect(authSq).toContain("showPermissionCoach('accessibility')");
    expect(authSq).toContain("showPermissionCoach('screen')");
    expect(authSq).toContain("showPermissionCoach('fullDisk')");
    expect(authSq).toContain("Privacy_Accessibility:'accessibility'");
    expect(authSq).toContain("Privacy_ScreenCapture:'screen'");
    expect(authSq).toContain("Privacy_AllFiles:'fullDisk'");
    expect(authSq).toContain("openPrivacyPane('Privacy_AllFiles')");
    expect(authSq).not.toContain('Privacy_AllFilesAccess');
    expect(authSq).not.toContain("Privacy_Microphone:'");
    expect(squeeze(stripComments(guardSrc))).toContain('showPermissionCoach(kind)');
  });

  it('the mic prompt path stays coach-free — the OS dialog is the UX there', () => {
    const mic = authSq.slice(authSq.indexOf('request-mic-permission'), authSq.indexOf('request-accessibility-permission'));
    expect(mic).not.toContain('showPermissionCoach');
  });

  it('every restart goes through the dev-safe relaunch helper', () => {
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
    const patch = squeeze(stripComments(read('scripts', 'patch-electron-icon.js')));
    expect(patch).toContain("'default_app.asar'");
    expect(patch).toContain('qm-dev-shim');
    expect(patch).toContain('consttarget=takePathArg()||QUICKMIND;');
    expect(patch).toContain("fs.copyFileSync(asarPath,asarPath+'.orig')");
    expect(patch).toContain('cur.equals(want)');
    expect(patch).toContain("'InfoPlist.strings'");
    expect(patch).toContain('CFBundleDisplayName="QuickMind";');
    expect(patch).toContain("execSync('killallDock')");
    expect(patch).toContain('fs.renameSync(renamedBin,electronBin)');
    expect(patch).toContain('CFBundleExecutableElectron');
    expect(patch).toContain("'Electron.app/Contents/MacOS/Electron'");
    expect(patch).toContain('process.defaultApp=true;');
    expect(patch).toContain("'com.quickmind.dev'");
    expect(patch).toContain('setId(plist);');
    expect(patch).toContain("entry.endsWith('.app')");
    expect(patch).toContain('persistent-apps');
    expect(patch).toContain('file-label');
    expect(patch).toContain("url.includes('node_modules/electron/dist/Electron.app')");
    expect(patch).toContain("execSync('killallcfprefsd')");
  });

  it('the bar names the pane the way this macOS does', () => {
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
    expect(overlaySq).toContain("const notice=$('lmNotice');if(notice)notice.hidden=false;".replace(/\s+/g, ''));
    expect(overlaySq).toContain('if(!data.owner||data.coached)return;');
    expect(overlaySq).toContain("confirmText:'OpenSystemSettings'");
    expect(stripSq).toContain('if(!data.owner||data.coached)return;');
    expect(stripSq).toContain('window.stripAPI.requestScreenRecordingPermission();');
    expect(overlaySq).toContain("constnotice=$('lmNotice');if(notice)notice.hidden=true;");
    expect(read('overlay.html')).toContain('id="lmNotice"');
  });
});
