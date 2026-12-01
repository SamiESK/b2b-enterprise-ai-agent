import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── QuickDot on macOS ────────────────────────────────────────────────────────
//
// "it doesnt show up at all in mac."
//
// It could not. Every selection-geometry probe in _checkSelection is behind
//
//     const wf = process.platform === 'win32' ? require('../lib/winFocus') : null;
//     if (wf) { ...getSelectionEndRect / ia2SelectionRect / findTextRect... }
//
// so off win32 `endRect` stayed null and the "No TEXT geometry → DON'T show"
// guard returned on EVERY selection. There was no path to _showDot on a Mac at
// all — not a permission problem, not a setting.
//
// The guard's two jobs are now met on macOS rather than skipped:
//   · placement — _computeDotPosition's mouse-based branch, which was
//     unreachable behind that return;
//   · no stray dots — by requiring REAL SELECTED TEXT, which is a stronger
//     signal than geometry (an icon has bounds; it has no selection).

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('macOS can reach _showDot at all', () => {
  const MD = read('ipc', 'magicDot.js');
  const S = squeeze(MD);

  it('a text selection on macOS survives the geometry guard', () => {
    expect(S).toContain("if(_isMac&&!endRect&&source!=='scroll'){");
    expect(S).toContain('if(!endRect&&!macSelected){');
  });

  it('it requires real TEXT, so an icon or empty space still shows nothing', () => {
    const branch = S.slice(S.indexOf("if(_isMac&&!endRect&&source!=='scroll'){"), S.indexOf('if(!endRect&&!macSelected){'));
    expect(branch).toContain('text.length>=MIN_SELECTION_LENGTH');
    expect(branch).toContain('macSelected=true;');
  });

  it('a scroll re-anchor never simulates a copy', () => {
    // Re-positioning on every scroll-settle must not press Cmd+C — the same
    // rule the Windows path already applies via `allowClipboard`.
    expect(S).toContain("source!=='scroll'");
  });

  it('with no rect the end point is CLEARED, not left stale', () => {
    // _selectionEndPoint is module state. Leaving the previous selection's
    // value would strand the dot where the last one was, which looks like a
    // positioning bug rather than a missing probe.
    expect(S).toContain('_selectionEndPoint=null;');
    const pos = S.slice(S.indexOf('if(endRect){'), S.indexOf('console.log(`[magic-dot]showdotin'));
    expect(pos).toContain('_selectionEndPoint={x:Math.round(dip.x),centerY:Math.round(dip.y)};');
  });

  it('the mouse-based placement branch it relies on still exists', () => {
    // The macOS path is only correct because _computeDotPosition can place a
    // dot from the gesture rect. Deleting that branch as "dead code" would
    // silently break macOS again.
    const fn = squeeze(MD.slice(MD.indexOf('function _computeDotPosition'), MD.indexOf('function _showDot')));
    expect(fn).toContain('if(_selectionEndPoint){');
    expect(fn).toContain('constrefPoint=_selectionAnchor||cursor;');
    expect(fn).toContain('const{leftX=0,rightX=refPoint.x,bottomY=refPoint.y}=_selectionBounds||{};');
  });

  it('the darwin clipboard probe restores what it borrowed', () => {
    // Reading the selection this way presses Cmd+C in the user's app. It has
    // to put the clipboard back, and not clobber a copy the user made in the
    // meantime.
    const probe = squeeze(MD.slice(MD.indexOf('async function _readSelectionViaClipboard'), MD.indexOf('function _computeDotPosition')));
    expect(probe).toContain("keystroke\"c\"usingcommanddown");
    expect(probe).toContain('clipboard.writeText(saved);');
    expect(probe).toContain('state.userClipboardActive');
  });

  it('a DELIBERATE action read bypasses the background throttle/cooldown', () => {
    // Now that highlight never probes, the ONLY read is when the user picks an
    // action — the 3s throttle and 1.5s user-clipboard cooldown must not block
    // it, or a second QuickDot within 3s reads nothing ("No text selected").
    const probe = squeeze(MD.slice(MD.indexOf('async function _readSelectionViaClipboard'), MD.indexOf('function _computeDotPosition')));
    expect(probe).toContain('constdeliberate=!!(opts&&opts.deliberate);');
    expect(probe).toContain('if(!deliberate&&state.userClipboardActive)');
    expect(probe).toContain('if(!deliberate){');
    // clipboardBusy stays unconditional (avoids racing another QM clipboard op).
    expect(probe).toContain('if(state.clipboardBusy)');
    // The two ACTION-time reads pass deliberate; the Windows highlight probe does not.
    const mdSq = squeeze(MD);
    expect(mdSq).toContain('await_readSelectedText({deliberate:true})');
    expect(mdSq.match(/await_readSelectedText\(\{deliberate:true\}\)/g)?.length).toBe(2);
  });

  it('a gesture-placed dot with no text closes quietly, never errors', () => {
    expect(squeeze(MD)).toContain("return{error:'Notextselected',noSelection:true};");
    expect(squeeze(read('magic-dot.js'))).toContain('elseif(res?.noSelection){');
  });

  it('the AX fuse clears after a CLEAN session, not just a version bump', () => {
    // The fuse is armed before the first probe and only cleared after it
    // settles; a graceful quit (or a dev Ctrl+C) in between left AX disabled
    // forever. A clean previous session clears it — a dirty one (a real segfault
    // is what the fuse exists to catch) keeps it.
    const a = squeeze(read('lib', 'macSelection.js'));
    expect(a).toContain('functionnoteLaunchOutcome(outcome){');
    expect(a).toContain('if(outcome&&outcome.prevClean===true){_clearFuse();_dead=false;}');
    expect(a).toContain('noteLaunchOutcome,pointIsTexty,focusedWindowTitle,focusedWindowFrame};');   // exported
    // main.js arms it with the SAME outcome the backdrop breaker uses.
    expect(squeeze(read('main.js')))
      .toContain("require('./lib/macSelection').noteLaunchOutcome(outcome);");
  });
});

describe('the dot never takes focus from the app under it', () => {
  // "when quickdot appears, it makes the app lose focus."
  //
  // focusable:false is NOT enough on macOS. Electron only applies
  // NSWindowStyleMaskNonactivatingPanel when the window is an NSPanel, so
  // without type:'panel' this was a plain NSWindow and showing it activated
  // QuickMind — the app under the selection lost key focus the moment the dot
  // appeared. Every other always-on-top overlay here already knew that; the
  // dot was the only one that did not.
  const MD = read('ipc', 'magicDot.js');
  const S = squeeze(MD);

  it('is a non-activating panel on macOS', () => {
    expect(S).toContain("...(process.platform==='darwin'?{type:'panel',visualEffectState:'active'}:{})");
    expect(S).toContain('focusable:false,');
  });

  it('is NOT natively resizable — a resizable transparent window blanks on focus', () => {
    // A resizable:true transparent window paints its web content transparent
    // (blank) when it becomes the key window — clicking an option keyed the dot
    // and blanked the picker, while the hotkey path (never key) stayed fine. The
    // strip and every other overlay here are resizable:false; the dot's auto-fit
    // and corner grips drive setBounds, which works regardless.
    expect(S).toContain('resizable:false,');
    expect(S, 'no leftover resizable:true').not.toContain('resizable:true,');
  });

  it('blurs with the NATIVE backdrop engine, not Electron setVibrancy', () => {
    // setVibrancy installs a sibling effect view that ends up ABOVE the web
    // content the instant the window becomes the KEY window (which it must, on a
    // click, to avoid summoning the main app) — the picker went to empty glass.
    // The native engine masks ONE effect view that stays BEHIND the content (like
    // the strip), so it survives becoming key and every resize.
    const glass = S.slice(S.indexOf('function_setMagicDotGlass('), S.indexOf('constMAGIC_DOT_ENABLED'));
    expect(glass, 'attaches the native engine').toContain('backdrop.attach(win,');
    expect(glass).toContain("backdrop.setMaterial(win,'acrylic')");
    expect(glass, 'collapsed drops material, keeps the mask').toContain("backdrop.setMaterial(win,'none')");
    expect(glass, 'no more Electron vibrancy on the dot').not.toContain('win.setVibrancy');
    // The shade goes INSIDE the glass, like the strip's and the popovers'. The
    // bare `popover` material follows the OS appearance — a pale grey sheet in
    // Light Mode over a white page, on which the picker's white text vanished.
    expect(glass, 'the tint slider\'s colour is painted into the glass').toContain('backdrop.applyNativeTint(win)');
    expect(glass.indexOf("backdrop.setMaterial(win,'acrylic')"), 'after the material exists to hold it').toBeLessThan(glass.indexOf('backdrop.applyNativeTint(win)'));
    // The mask is re-asserted to the live rect on every resize.
    expect(S).toContain('function_reshapeDotGlass()');
    expect(S).toContain('backdrop.setShape(win,{x:0,y:0,radius:_DOT_GLASS_RADIUS})');
  });

  it('drags the header via the setPosition loop, NOT -webkit-app-region (which activates the app)', () => {
    // GROUND TRUTH from a [winmgr:RAISE] diagnostic build: dragging the header
    // fired 'focus' on the main window with an EMPTY native stack while the dot
    // was up — i.e. macOS pulled the main window forward because the drag
    // ACTIVATED the QuickMind app. The culprit is the native drag region
    // (-webkit-app-region: drag → performWindowDragWithEvent), NOT the manual
    // setPosition loop (which moves only the dot window and never activates).
    // So on macOS the app-region drag is neutralised and the header routes
    // through magic-dot:drag-start on every platform.
    const js = squeeze(read('magic-dot.js'));
    // mac: the header's drag region is turned OFF at runtime.
    expect(js).toContain("_hdr.style.setProperty('-webkit-app-region','no-drag');");
    // the mousedown always drives the manual loop — no mac early-return.
    expect(js).toContain('window.magicDotAPI.dragStart();');
    expect(js, 'the mac early-return that handed the drag to AppKit is gone')
      .not.toContain('if(/mac/i.test(navigator.platform))return;');
  });

  it('is focusable from show so a click claims key (no summon), with the glass repainted on focus', () => {
    // The ONLY thing that stops a click from summoning the main window is the DOT
    // becoming the key window: click-activating a specific window raises only THAT
    // window, whereas a non-key dot forces macOS to raise MAIN. (Making main
    // non-focusable does NOT help — macOS still raises it on activation.)
    // type:'panel' does not yield an NSPanel here, so the dot can't be a
    // nonactivating panel; instead it is made focusable right after the inactive
    // reveal — BEFORE any click, because the dot is placed under the cursor and
    // the first action is often an immediate click with no hover.
    const md = squeeze(read('ipc', 'magicDot.js'));
    // focusable set at show time, after showInactive, on mac.
    expect(md).toMatch(/win\.showInactive\(\);[\s\S]{0,400}win\.setFocusable\(true\)/);
    // The blank the dot showed on becoming key is not patched here any more — the
    // glass is drawn by the native backdrop engine, which does not blank on a
    // key-window change (see the "blurs with the NATIVE backdrop engine" test).
    expect(md, 'no setVibrancy repaint hacks remain').not.toContain('_repaintDot');
    // The abandoned "make MAIN non-focusable" approach must be fully gone — it
    // did not work (main was still raised).
    expect(md).not.toContain('_suppressMainRaiseForDot');
    // No per-expand focusable toggle any more — it is set once, at show.
    expect(md).not.toContain('setFocusable(false)');
  });

  it('a mouse-clicked option renders like a hotkey — defocus to non-key first', () => {
    // Both paths call expand()+runPrompt with identical render logic; the ONLY
    // difference is the window's key state. A click keys the transparent window,
    // which then paints its content blank; the hotkey path never keys it. So the
    // click handler drops the window back to the hotkey state (hide→showInactive
    // in the main process, which hands focus to the source app, no main summon)
    // BEFORE running.
    const dot = squeeze(read('magic-dot.js'));
    expect(dot, 'click awaits defocus before running')
      .toMatch(/awaitwindow\.magicDotAPI\.defocusForRender\(\);[\s\S]{0,80}runPrompt\(p\.id/);
    const md = squeeze(read('ipc', 'magicDot.js'));
    expect(md).toContain("ipcMain.handle('magic-dot:defocus-for-render'");
    // Preferred: [NSApp deactivate] (no window hidden = no flicker, no summon).
    expect(md, 'leaves key state seamlessly via native deactivate')
      .toContain('backdrop.deactivateApp()');
    // Fallback keeps the old hide/show for a platform/binary without it.
    expect(md, 'hide/show fallback').toMatch(/win\.hide\(\);win\.showInactive\(\);/);
    // The native deactivate really is [NSApp deactivate], exported + optional.
    const mm = read('native', 'qm-backdrop', 'src', 'vibrancy.mm');
    expect(mm).toContain('[NSApp deactivate]');
    expect(mm).toContain('exports.Set("deactivateApp"');
  });

  it('determines editability even when the AX probe is fused off (gesture path)', () => {
    // When mac-ax is DISABLED the selection read falls to the gesture path, which
    // used to never check editability — so _isEditable stayed false and only READ
    // prompts showed, on every field. Now the gesture path runs _checkMacEditable
    // (osascript), and _checkMacEditable sets _editablePromise so the picker
    // (get-prompts-filtered, which awaits it) sees the settled answer instead of
    // reading false too early.
    const md = squeeze(read('ipc', 'magicDot.js'));
    // _checkMacEditable publishes its result through _editablePromise.
    expect(md).toMatch(/function_checkMacEditable\(\)\{[\s\S]{0,120}_editablePromise=newPromise/);
    // The gesture fallback calls it (so an editable field still offers Replace).
    expect(md).toMatch(/_pendingSelectionRead=true;[\s\S]{0,200}_checkMacEditable\(\);/);
    // The picker still gates the split on _editablePromise — now bounded by a
    // race so a slow osascript probe cannot stall it (the render no longer
    // waits on the server, so this is the only wait left).
    expect(md).toMatch(/get-prompts-filtered'[\s\S]{0,400}Promise\.race\(\[_editablePromise/);
  });

  it('option hotkeys still fire while the picker is open (reuse the captured selection)', () => {
    // Making the dot focusable means the OPEN picker can hold focus, so a hotkey
    // that re-reads the selection with Cmd+C reads nothing from the source app
    // and used to abort — the option hotkeys only worked while the bare dot
    // showed. The hotkey now falls back to _activeSelectionText when the re-read
    // is empty and a dot is already up.
    const md = squeeze(read('ipc', 'magicDot.js'));
    expect(md).toMatch(/if\(!text&&_activeSelectionText&&[\s\S]{0,120}\)\{[\s\S]{0,200}text=_activeSelectionText;/);
  });

  it("app 'activate' skips the main-window restore while the QuickDot is up", () => {
    // Defence-in-depth for the Dock-reopen path, NOT the drag fix (a header drag
    // is reported as 'did-become-active', not 'activate', so this guard never
    // ran for the drag — the real fix is neutralising the app-region drag, see
    // the header-drag test above). Kept because a genuine Dock reopen while the
    // QuickDot happens to be up should not yank the main window forward either.
    const main = squeeze(read('main.js'));
    const handler = main.slice(main.indexOf('app.on("activate",()=>{'), main.indexOf('app.on("activate",()=>{') + 900);
    expect(handler).toContain('constdot=state.magicDotWindow;');
    expect(handler).toContain('constdotVisible=!!(dot&&!dot.isDestroyed()&&dot.isVisible());');
    expect(handler).toMatch(/if\(quickDotOwnsReopen\(\{dotVisible,dotClosedAt:state\.magicDotClosedAt,now:Date\.now\(\)\}\)\)\{[\s\S]*?return;\}/);
    // …and before any restore.
    expect(handler.indexOf('quickDotOwnsReopen(')).toBeLessThan(handler.indexOf('windowManager.activateMainWindow()'));
    expect(main).toContain("const{quickDotOwnsReopen}=require('./lib/quickDotReopen');");
  });

  it('is shown INACTIVE, not shown', () => {
    // show:true orders the window front through the activating path even on a
    // panel, so construction is deferred and showInactive does the reveal.
    expect(S).toContain('show:false,');
    expect(S).toContain('win.showInactive();');
    expect(S, 'never the focusing form').not.toMatch(/win\.show\(\);/);
  });

  it('still passes clicks through everywhere but the dot itself', () => {
    // Focus and hit-testing are separate: a panel that swallowed clicks on its
    // transparent area would be just as broken.
    expect(S).toContain('win.setIgnoreMouseEvents(true,{forward:true});');
  });
});

describe('placement matches the Windows intent — end of the text', () => {
  const MD = read('ipc', 'magicDot.js');
  const S = squeeze(MD);

  it('macOS feeds an endRect so it takes the PRECISE branch', () => {
    // Windows earns the end-of-text position with UIA/IA2/FindText. For a drag
    // the mouse-up point is that same answer by another route, and handing it
    // in as an endRect buys the 4px gap, the vertical centring and the
    // flip/flipx edge handling rather than the cruder bbox fallback.
    expect(S).toContain("const_g=dragEnd(_dragFrom,_gesturePoint);endRect={endX:_g.x,centerY:_g.y,source:'gesture'};");
  });

  it('uses the END of the drag in reading order, never the drag bounding box', () => {
    // Dragging right-to-left or upward ends at the box's LEFT or TOP, so
    // rightX/bottomY would put the dot at the wrong corner of the very
    // selection it is following. The release point is the end of a drag
    // downward; a drag upward ends where it was PRESSED (lib/quickDotPlace.js
    // dragEnd, tested in quickdot-place.test.js). (The branch also probes
    // _selectionBounds corners for TEXT, which is placement-neutral — so pin
    // the endRect assignment itself, not the whole branch.)
    expect(S).toContain("const_g=dragEnd(_dragFrom,_gesturePoint);endRect={endX:_g.x,centerY:_g.y,source:'gesture'};");
    expect(S).toContain('_dragFrom=downPos?{x:downPos.x,y:downPos.y}:null;');
    expect(S, 'placement never reads a bounding-box corner')
      .not.toContain('endX:_selectionBounds.rightX');
  });
});

describe('the AX probe — exact placement, no clipboard', () => {
  // The gesture fallback is right for a drag (release point == end of the
  // selection) and wrong for a DOUBLE-CLICK, where down == up and the dot lands
  // mid-word. lib/macSelection.js answers both properly, and reads the text
  // without pressing Cmd+C in the user's app.
  const AX = read('lib', 'macSelection.js');
  const A = squeeze(AX);
  const MD = squeeze(read('ipc', 'magicDot.js'));

  it('asks for the LAST CHARACTER, not the selection box', () => {
    // AXBoundsForRange over the whole range returns a BOUNDING BOX. For a
    // selection that wraps, the box's right edge is the end of the widest
    // line — nowhere near where the text stops.
    expect(A).toContain('lastBuf.writeBigInt64LE(BigInt(loc+len-1),0);');
    expect(A).toContain('lastBuf.writeBigInt64LE(1n,8);');
    expect(A).toContain('_AXValueCreate(kAXValueCFRangeType,lastBuf)');
    expect(A).toContain("endX:Math.round(x+w),centerY:Math.round(y+h/2)");
  });

  it('answers three ways: text, a real empty (null), or unreadable', () => {
    // The distinction is what lets QuickDot stop pressing Cmd+C on every
    // highlight: "can't read this element" (web view / no grant) must NOT be
    // confused with "this text field is empty". The first falls back to the
    // gesture; the second shows no dot at all.
    // A DISABLED AX path (fuse tripped / FFI didn't load) is unreadable, NOT
    // "no selection" — else a tripped fuse showed no dot at all on any select.
    expect(A).toContain('if(!_init())return{unreadable:true};');
    expect(A).toContain('if(!_AXIsProcessTrusted())return{unreadable:true};');
    expect(A).toContain('if(!focused)return{unreadable:true};');
    // AXSelectedText NOT IMPLEMENTED (Chrome/web) → try the way web content
    // DOES answer (a text marker range) and only then call it unreadable.
    // Reporting Chrome as unreadable is what made the gesture fallback fire on
    // every double-click in a browser — see quickdot-selection-evidence.test.js.
    expect(A).toContain('if(cfText===null){constmarked=_readMarkerSelection(focused);');
    expect(A).toContain('if(marked!==undefined)returnmarked;return{unreadable:true};}');
    // A readable field that is genuinely empty → null (definitively no selection).
    expect(A).toContain('if(!text)returnnull;');
    // An internal probe error is "could not read", not "empty".
    expect(A).toContain("console.warn('[mac-ax]probefailed:',e&&e.message);return{unreadable:true};");
    // Text WITHOUT geometry is still useful — the selection itself, plus editability.
    expect(A).toContain("return{text,editable,endX:null,centerY:null,via:'range'};");
  });

  it('releases every CF ref it copies', () => {
    // CopyAttributeValue/ValueCreate follow the CF *Copy/Create* rule: the
    // caller owns the result. Six refs per probe, on a path that runs on every
    // selection — leaking them would be a slow drip with no visible symptom.
    const fin = A.slice(A.indexOf('}finally{'));
    ['axRect', 'lastCharVal', 'axRange', 'cfText', 'focused', 'sysWide']
      .forEach((r) => expect(fin, `${r} released`).toContain(`_release(${r})`));
  });

  it('NEVER narrows a pointer to a JS number', () => {
    // THE CRASH. Refs were read out of a Buffer as BigInt and passed back
    // through Number():
    //
    //   -[NSIndexPath _getCString:maxLength:encoding:]: unrecognized selector
    //   sent to instance 0x8be1d8d229f14400
    //
    // _getCString:maxLength:encoding: IS CFStringGetCString, and that address
    // has its high bit set — a TAGGED POINTER, which is what macOS uses for
    // small objects including the short NSStrings AXSelectedText returns.
    // Number() drops the low ten bits of anything above 2^53, so every
    // CFRelease and every read addressed a neighbouring object.
    expect(A, "no 'intptr' — that is the type that lost the bits").not.toMatch(/'intptr'/);
    // The pointer OUT-PARAMS must come back through koffi's array form. The
    // readBigInt64LE calls that remain read CFRange location/length, which are
    // indices — values, not addresses — and are safe in a Buffer.
    expect(A, 'the attribute out-param is an array, not a buffer').not.toContain('constout=Buffer.alloc(8);');
    expect(A, 'the parameterized out-param is an array too').not.toContain('constrectOut=Buffer.alloc(8);');
    // Opaque pointers in, opaque pointers out.
    expect(A).toContain("_koffi.out(_koffi.pointer('void*'))");
    expect(A).toContain("ax.func('AXUIElementCreateSystemWide','void*',[])");
    expect(A).toContain('constout=[null];');
    expect(A).toContain('returnout[0]||null;');
    // The struct reads that REMAIN are CFRange/CGRect payloads, not pointers —
    // those are values and are safe to read out of a Buffer.
    expect(A).toContain('rangeBuf.readBigInt64LE(0)');
    expect(A).toContain('rectBuf.readDoubleLE(0)');
  });

  it('is fused, because FFI cannot be caught', () => {
    // A wrong signature here is a segfault in the MAIN process — no try/catch
    // saves the app. Marker written before the first probe, removed once one
    // returns; still there at next launch ⇒ stay off for this build.
    expect(A).toContain('_armFuse();');
    expect(A).toContain('_dead=true;');
    // It must survive PAST the first probe. The first version cleared after
    // one success — and the crash it existed to catch happened on a later
    // probe, because whether AX returns a tagged pointer depends on the
    // focused app's string, not on which probe it is.
    expect(A).toContain('constFUSE_SETTLE_PROBES=8;');
    expect(A).toContain('if(_armed&&++_returned>=FUSE_SETTLE_PROBES){_clearFuse();_armed=false;}');
    expect(A).toContain('if(!_armed&&_returned<FUSE_SETTLE_PROBES){_armFuse();_armed=true;}');
    // Scoped to the build, so a fix is not locked out by a stale marker.
    expect(A).toContain('if(raw!==ver){_clearFuse();returnfalse;}');
  });

  it('AX first, then a gesture-placed dot — and NO clipboard on highlight', () => {
    expect(MD).toContain("require('../lib/macSelection').readSelection()");
    // AX block first, gesture fallback after it.
    const iAxBlock = MD.indexOf("if(_isMac&&!endRect&&source!=='scroll'){");
    const iFallback = MD.indexOf("if(_isMac&&!macSelected&&!endRect&&source!=='scroll'&&_axUnreadable&&_gesturePoint&&_pointHasText===true){");
    expect(iAxBlock).toBeGreaterThan(-1);
    expect(iFallback, 'the gesture fallback comes after the AX probe').toBeGreaterThan(iAxBlock);
    // The fallback runs ONLY when AX could not READ the selection (_axUnreadable),
    // never on a readable-but-empty field — that is what stops a stray dot on an
    // empty-space drag while still covering Chrome/web.
    expect(MD).toContain('if(ax&&ax.unreadable){_axUnreadable=true;');
    // And it places the dot from the gesture, defers the read, and does NOT
    // touch the clipboard at highlight time.
    const fb = MD.slice(iFallback, iFallback + 420);
    expect(fb).toContain("const_g=dragEnd(_dragFrom,_gesturePoint);endRect={endX:_g.x,centerY:_g.y,source:'gesture'};");
    expect(fb).toContain('_pendingSelectionRead=true;');
    expect(fb).not.toContain('_readSelectedText(');
    // An AX hit with no geometry still shows the dot, placed by gesture. Where
    // the text ends comes from how AX measured it (lib/quickDotPlace.js
    // macSelectionEnd: the last character, or web content's bounding box read
    // with the gesture).
    expect(MD).toContain('constend=macSelectionEnd(ax,{source,from:_dragFrom,to:_gesturePoint,window:_endContext(source).window});');
    expect(MD).toContain('if(end)endRect={endX:end.x,centerY:end.y,source:end.via};');
  });

  it('ships in the packaged app', () => {
    // build.files is an ALLOWLIST — a lib/ file missing from it is only absent
    // when packaged, which is the worst time to find out.
    const pkg = JSON.parse(read('package.json'));
    expect(shipsPattern('lib/**/*.js')).toBe(true);
  });
});

describe('editable vs read-only, on macOS', () => {
  // QuickDot splits its presets: rewrite-in-place actions only make sense where
  // the text can be written back. Offering "Improve" on a web article that then
  // silently cannot accept the result is worse than not offering it.
  const AX = read('lib', 'macSelection.js');
  const A = squeeze(AX);
  const MD = squeeze(read('ipc', 'magicDot.js'));

  it('asks CAN I WRITE THIS, not what does it look like', () => {
    // AXUIElementIsAttributeSettable(focused, kAXSelectedText) is literally the
    // capability a replace action needs. The old check pattern-matched a role
    // string, which missed contenteditable surfaces and called read-only text
    // fields editable.
    expect(A).toContain("ax.func('AXUIElementIsAttributeSettable','int',['void*','void*','void*'])");
    const fn = A.slice(A.indexOf('function_readEditable('), A.indexOf('functionreadSelection('));
    expect(fn.indexOf('_settable(focused,_kSelText)'), 'selection first')
      .toBeLessThan(fn.indexOf('_settable(focused,_kValue)'));
  });

  it('distinguishes "no" from "did not answer"', () => {
    // The three-valued result is the whole design. An app that answers false
    // has told us something and is believed; only an app that errors gets a
    // guess from its role.
    const st = A.slice(A.indexOf('function_settable('), A.indexOf('constEDITABLE_ROLES'));
    expect(st).toContain('if(err!==0)returnnull;');
    expect(st).toContain('returnout[0]!==0;');
    const fn = A.slice(A.indexOf('function_readEditable('), A.indexOf('functionreadSelection('));
    expect(fn).toContain('if(sel===false||val===false)returnfalse;');
    // …and the role guess sits AFTER that, unreachable when either answered.
    expect(fn.indexOf('EDITABLE_ROLES.test')).toBeGreaterThan(fn.indexOf('if(sel===false||val===false)returnfalse;'));
  });

  it('releases the role ref it borrows for the fallback', () => {
    const fn = A.slice(A.indexOf('function_readEditable('), A.indexOf('functionreadSelection('));
    expect(fn).toContain('finally{_release(roleRef);}');
  });

  it('rides along with the text, on the same focused element', () => {
    // One probe, one element, one answer — not a second async round trip that
    // could describe a different element by the time it lands.
    expect(A).toContain('consteditable=_readEditable(focused);');
    expect(A).toContain("return{text,editable,endX:Math.round(x+w),centerY:Math.round(y+h/2),via:'range'};");
    // Every early return that carries text carries the verdict too.
    expect(A).not.toContain('return{text,endX:null,centerY:null};');
  });

  it('reaches the picker synchronously, before it can read a stale value', () => {
    // _checkMacEditable fires an osascript that can resolve AFTER the picker
    // has read _isEditable. The AX answer is already in hand, so it is assigned
    // outright and the awaited promise is replaced with the settled value.
    expect(MD).toContain("if(typeof ax.editable==='boolean'){".replace(/ /g, ''));
    expect(MD).toContain('_isEditable=ax.editable;');
    expect(MD).toContain('_editablePromise=Promise.resolve(_isEditable);');
    // The picker still reports editability from _isEditable (now returning the
    // cached prompt list — the server sync moved off the critical path).
    expect(MD).toContain('return{prompts:cached,editable:_isEditable};');
  });
});

/**
 * CLOSING QUICKDOT MUST NOT BRING BACK THE MAIN WINDOW (2026-10-28).
 *
 * "The overlay is minimized. Then I hit the x button for the quick dot menu.
 * It brings up the overlay." Two ways there, both closed:
 *
 *   · a click on the dot makes it the key window of an active QuickMind;
 *     closing the key window of the active app hands key to the app's next
 *     window, the main window. So the dot hands the focus back to the app
 *     under the selection BEFORE it goes ([NSApp deactivate], as the render
 *     path already does);
 *   · the click's activation can reach main.js as a "reopen" AFTER the 220 ms
 *     fade has closed the dot, when the guard no longer saw a dot. So the dot
 *     keeps the reopen for a moment after it closes (lib/quickDotReopen.js).
 *
 * Neither path runs off a Mac, so the wiring is held by shape and the decision
 * by a pure function.
 */
import { createRequire } from 'module';
import { createRequire as __cr } from 'module';
const { ships, shipsPattern } = __cr(import.meta.url)('./fixtures/shipped.js');
const requireQD = createRequire(import.meta.url);

describe('closing QuickDot leaves the main window where it was', () => {
  const { quickDotOwnsReopen, QUICKDOT_REOPEN_GRACE_MS } = requireQD(path.join(DESKTOP, 'lib', 'quickDotReopen.js'));
  const MD = squeeze(read('ipc', 'magicDot.js'));

  it('a reopen while the dot is up is the dot’s', () => {
    expect(quickDotOwnsReopen({ dotVisible: true, dotClosedAt: 0, now: 5000 })).toBe(true);
  });

  it('…and for a moment after it closes, which is when the × click’s activation lands', () => {
    const closedAt = 10_000;
    expect(quickDotOwnsReopen({ dotVisible: false, dotClosedAt: closedAt, now: closedAt + 300 })).toBe(true);
    expect(quickDotOwnsReopen({ dotVisible: false, dotClosedAt: closedAt, now: closedAt + QUICKDOT_REOPEN_GRACE_MS - 1 })).toBe(true);
    expect(QUICKDOT_REOPEN_GRACE_MS).toBeGreaterThan(220);       // longer than the fade
    expect(QUICKDOT_REOPEN_GRACE_MS).toBeLessThanOrEqual(2000);  // a Dock click soon after still works
  });

  it('a real Dock click with no dot about restores the main window as before', () => {
    expect(quickDotOwnsReopen({ dotVisible: false, dotClosedAt: 0, now: 99_999 })).toBe(false);
    expect(quickDotOwnsReopen({ dotVisible: false, dotClosedAt: 10_000, now: 10_000 + QUICKDOT_REOPEN_GRACE_MS })).toBe(false);
    expect(quickDotOwnsReopen({ dotVisible: false, dotClosedAt: 10_000, now: 9_000 }), 'a clock that went back is not a recent close').toBe(false);
  });

  it('every close stamps the time the guard reads', () => {
    const closed = MD.slice(MD.indexOf("win.on('closed',()=>{"), MD.indexOf("win.on('moved'"));
    expect(closed).toContain('state.magicDotClosedAt=Date.now();');
    expect(read('lib', 'appState.js')).toMatch(/magicDotClosedAt: 0,/);
  });

  it('hands the focus back to the app under the selection before it goes', () => {
    const fn = MD.slice(MD.indexOf('function_handBackFocus(){'), MD.indexOf('function_fadeOutAndClose(){'));
    expect(fn).toContain('if(!_isMac||_sourceIsOwnWindow)return;');
    // only when the dot holds the focus: a click-away already gave it to another app
    expect(fn).toContain('if(!win||win.isDestroyed()||!win.isFocused())return;');
    expect(fn).toContain('constr=backdrop.deactivateApp();');
    const fade = MD.slice(MD.indexOf('function_fadeOutAndClose(){'), MD.indexOf('_fadeOutTimer=setInterval('));
    expect(fade, 'after the mid-prompt and already-fading guards, before the fade').toMatch(/if\(_fadeOutTimer\)return;(\/\/[a-z]*)?_handBackFocus\(\);/);
    expect(MD).toContain("ipcMain.on('magic-dot:dismiss',()=>{_handBackFocus();_dismissDot();});");
  });

  it('…unless the selection is in a QuickMind window (the right-click menu): read before the dot exists', () => {
    const show = MD.slice(MD.indexOf('function_showDot(text,opts){'), MD.indexOf('constwin=newBrowserWindow({'));
    expect(show).toContain('_sourceIsOwnWindow=!!BrowserWindow.getFocusedWindow();');
  });
});
