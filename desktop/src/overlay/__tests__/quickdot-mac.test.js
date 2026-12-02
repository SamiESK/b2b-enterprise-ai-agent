import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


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
    expect(S).toContain("source!=='scroll'");
  });

  it('with no rect the end point is CLEARED, not left stale', () => {
    expect(S).toContain('_selectionEndPoint=null;');
    const pos = S.slice(S.indexOf('if(endRect){'), S.indexOf('console.log(`[magic-dot]showdotin'));
    expect(pos).toContain('_selectionEndPoint={x:Math.round(dip.x),centerY:Math.round(dip.y)};');
  });

  it('the mouse-based placement branch it relies on still exists', () => {
    const fn = squeeze(MD.slice(MD.indexOf('function _computeDotPosition'), MD.indexOf('function _showDot')));
    expect(fn).toContain('if(_selectionEndPoint){');
    expect(fn).toContain('constrefPoint=_selectionAnchor||cursor;');
    expect(fn).toContain('const{leftX=0,rightX=refPoint.x,bottomY=refPoint.y}=_selectionBounds||{};');
  });

  it('the darwin clipboard probe restores what it borrowed', () => {
    const probe = squeeze(MD.slice(MD.indexOf('async function _readSelectionViaClipboard'), MD.indexOf('function _computeDotPosition')));
    expect(probe).toContain("keystroke\"c\"usingcommanddown");
    expect(probe).toContain('clipboard.writeText(saved);');
    expect(probe).toContain('state.userClipboardActive');
  });

  it('a DELIBERATE action read bypasses the background throttle/cooldown', () => {
    const probe = squeeze(MD.slice(MD.indexOf('async function _readSelectionViaClipboard'), MD.indexOf('function _computeDotPosition')));
    expect(probe).toContain('constdeliberate=!!(opts&&opts.deliberate);');
    expect(probe).toContain('if(!deliberate&&state.userClipboardActive)');
    expect(probe).toContain('if(!deliberate){');
    expect(probe).toContain('if(state.clipboardBusy)');
    const mdSq = squeeze(MD);
    expect(mdSq).toContain('await_readSelectedText({deliberate:true})');
    expect(mdSq.match(/await_readSelectedText\(\{deliberate:true\}\)/g)?.length).toBe(2);
  });

  it('a gesture-placed dot with no text closes quietly, never errors', () => {
    expect(squeeze(MD)).toContain("return{error:'Notextselected',noSelection:true};");
    expect(squeeze(read('magic-dot.js'))).toContain('elseif(res?.noSelection){');
  });

  it('the AX fuse clears after a CLEAN session, not just a version bump', () => {
    const a = squeeze(read('lib', 'macSelection.js'));
    expect(a).toContain('functionnoteLaunchOutcome(outcome){');
    expect(a).toContain('if(outcome&&outcome.prevClean===true){_clearFuse();_dead=false;}');
    expect(a).toContain('noteLaunchOutcome,pointIsTexty,focusedWindowTitle,focusedWindowFrame};');
    expect(squeeze(read('main.js')))
      .toContain("require('./lib/macSelection').noteLaunchOutcome(outcome);");
  });
});

describe('the dot never takes focus from the app under it', () => {
  const MD = read('ipc', 'magicDot.js');
  const S = squeeze(MD);

  it('is a non-activating panel on macOS', () => {
    expect(S).toContain("...(process.platform==='darwin'?{type:'panel',visualEffectState:'active'}:{})");
    expect(S).toContain('focusable:false,');
  });

  it('is NOT natively resizable — a resizable transparent window blanks on focus', () => {
    expect(S).toContain('resizable:false,');
    expect(S, 'no leftover resizable:true').not.toContain('resizable:true,');
  });

  it('blurs with the NATIVE backdrop engine, not Electron setVibrancy', () => {
    const glass = S.slice(S.indexOf('function_setMagicDotGlass('), S.indexOf('constMAGIC_DOT_ENABLED'));
    expect(glass, 'attaches the native engine').toContain('backdrop.attach(win,');
    expect(glass).toContain("backdrop.setMaterial(win,'acrylic')");
    expect(glass, 'collapsed drops material, keeps the mask').toContain("backdrop.setMaterial(win,'none')");
    expect(glass, 'no more Electron vibrancy on the dot').not.toContain('win.setVibrancy');
    expect(glass, 'the tint slider\'s colour is painted into the glass').toContain('backdrop.applyNativeTint(win)');
    expect(glass.indexOf("backdrop.setMaterial(win,'acrylic')"), 'after the material exists to hold it').toBeLessThan(glass.indexOf('backdrop.applyNativeTint(win)'));
    expect(S).toContain('function_reshapeDotGlass()');
    expect(S).toContain('backdrop.setShape(win,{x:0,y:0,radius:_DOT_GLASS_RADIUS})');
  });

  it('drags the header via the setPosition loop, NOT -webkit-app-region (which activates the app)', () => {
    const js = squeeze(read('magic-dot.js'));
    expect(js).toContain("_hdr.style.setProperty('-webkit-app-region','no-drag');");
    expect(js).toContain('window.magicDotAPI.dragStart();');
    expect(js, 'the mac early-return that handed the drag to AppKit is gone')
      .not.toContain('if(/mac/i.test(navigator.platform))return;');
  });

  it('is focusable from show so a click claims key (no summon), with the glass repainted on focus', () => {
    const md = squeeze(read('ipc', 'magicDot.js'));
    expect(md).toMatch(/win\.showInactive\(\);[\s\S]{0,400}win\.setFocusable\(true\)/);
    expect(md, 'no setVibrancy repaint hacks remain').not.toContain('_repaintDot');
    expect(md).not.toContain('_suppressMainRaiseForDot');
    expect(md).not.toContain('setFocusable(false)');
  });

  it('a mouse-clicked option renders like a hotkey — defocus to non-key first', () => {
    const dot = squeeze(read('magic-dot.js'));
    expect(dot, 'click awaits defocus before running')
      .toMatch(/awaitwindow\.magicDotAPI\.defocusForRender\(\);[\s\S]{0,80}runPrompt\(p\.id/);
    const md = squeeze(read('ipc', 'magicDot.js'));
    expect(md).toContain("ipcMain.handle('magic-dot:defocus-for-render'");
    expect(md, 'leaves key state seamlessly via native deactivate')
      .toContain('backdrop.deactivateApp()');
    expect(md, 'hide/show fallback').toMatch(/win\.hide\(\);win\.showInactive\(\);/);
    const mm = read('native', 'qm-backdrop', 'src', 'vibrancy.mm');
    expect(mm).toContain('[NSApp deactivate]');
    expect(mm).toContain('exports.Set("deactivateApp"');
  });

  it('determines editability even when the AX probe is fused off (gesture path)', () => {
    const md = squeeze(read('ipc', 'magicDot.js'));
    expect(md).toMatch(/function_checkMacEditable\(\)\{[\s\S]{0,120}_editablePromise=newPromise/);
    expect(md).toMatch(/_pendingSelectionRead=true;[\s\S]{0,200}_checkMacEditable\(\);/);
    expect(md).toMatch(/get-prompts-filtered'[\s\S]{0,400}Promise\.race\(\[_editablePromise/);
  });

  it('option hotkeys still fire while the picker is open (reuse the captured selection)', () => {
    const md = squeeze(read('ipc', 'magicDot.js'));
    expect(md).toMatch(/if\(!text&&_activeSelectionText&&[\s\S]{0,120}\)\{[\s\S]{0,200}text=_activeSelectionText;/);
  });

  it("app 'activate' skips the main-window restore while the QuickDot is up", () => {
    const main = squeeze(read('main.js'));
    const handler = main.slice(main.indexOf('app.on("activate",()=>{'), main.indexOf('app.on("activate",()=>{') + 900);
    expect(handler).toContain('constdot=state.magicDotWindow;');
    expect(handler).toContain('constdotVisible=!!(dot&&!dot.isDestroyed()&&dot.isVisible());');
    expect(handler).toMatch(/if\(quickDotOwnsReopen\(\{dotVisible,dotClosedAt:state\.magicDotClosedAt,now:Date\.now\(\)\}\)\)\{[\s\S]*?return;\}/);
    expect(handler.indexOf('quickDotOwnsReopen(')).toBeLessThan(handler.indexOf('windowManager.activateMainWindow()'));
    expect(main).toContain("const{quickDotOwnsReopen}=require('./lib/quickDotReopen');");
  });

  it('is shown INACTIVE, not shown', () => {
    expect(S).toContain('show:false,');
    expect(S).toContain('win.showInactive();');
    expect(S, 'never the focusing form').not.toMatch(/win\.show\(\);/);
  });

  it('still passes clicks through everywhere but the dot itself', () => {
    expect(S).toContain('win.setIgnoreMouseEvents(true,{forward:true});');
  });
});

describe('placement matches the Windows intent — end of the text', () => {
  const MD = read('ipc', 'magicDot.js');
  const S = squeeze(MD);

  it('macOS feeds an endRect so it takes the PRECISE branch', () => {
    expect(S).toContain("const_g=dragEnd(_dragFrom,_gesturePoint);endRect={endX:_g.x,centerY:_g.y,source:'gesture'};");
  });

  it('uses the END of the drag in reading order, never the drag bounding box', () => {
    expect(S).toContain("const_g=dragEnd(_dragFrom,_gesturePoint);endRect={endX:_g.x,centerY:_g.y,source:'gesture'};");
    expect(S).toContain('_dragFrom=downPos?{x:downPos.x,y:downPos.y}:null;');
    expect(S, 'placement never reads a bounding-box corner')
      .not.toContain('endX:_selectionBounds.rightX');
  });
});

describe('the AX probe — exact placement, no clipboard', () => {
  const AX = read('lib', 'macSelection.js');
  const A = squeeze(AX);
  const MD = squeeze(read('ipc', 'magicDot.js'));

  it('asks for the LAST CHARACTER, not the selection box', () => {
    expect(A).toContain('lastBuf.writeBigInt64LE(BigInt(loc+len-1),0);');
    expect(A).toContain('lastBuf.writeBigInt64LE(1n,8);');
    expect(A).toContain('_AXValueCreate(kAXValueCFRangeType,lastBuf)');
    expect(A).toContain("endX:Math.round(x+w),centerY:Math.round(y+h/2)");
  });

  it('answers three ways: text, a real empty (null), or unreadable', () => {
    expect(A).toContain('if(!_init())return{unreadable:true};');
    expect(A).toContain('if(!_AXIsProcessTrusted())return{unreadable:true};');
    expect(A).toContain('if(!focused)return{unreadable:true};');
    expect(A).toContain('if(cfText===null){constmarked=_readMarkerSelection(focused);');
    expect(A).toContain('if(marked!==undefined)returnmarked;return{unreadable:true};}');
    expect(A).toContain('if(!text)returnnull;');
    expect(A).toContain("console.warn('[mac-ax]probefailed:',e&&e.message);return{unreadable:true};");
    expect(A).toContain("return{text,editable,endX:null,centerY:null,via:'range'};");
  });

  it('releases every CF ref it copies', () => {
    const fin = A.slice(A.indexOf('}finally{'));
    ['axRect', 'lastCharVal', 'axRange', 'cfText', 'focused', 'sysWide']
      .forEach((r) => expect(fin, `${r} released`).toContain(`_release(${r})`));
  });

  it('NEVER narrows a pointer to a JS number', () => {
    expect(A, "no 'intptr' — that is the type that lost the bits").not.toMatch(/'intptr'/);
    expect(A, 'the attribute out-param is an array, not a buffer').not.toContain('constout=Buffer.alloc(8);');
    expect(A, 'the parameterized out-param is an array too').not.toContain('constrectOut=Buffer.alloc(8);');
    expect(A).toContain("_koffi.out(_koffi.pointer('void*'))");
    expect(A).toContain("ax.func('AXUIElementCreateSystemWide','void*',[])");
    expect(A).toContain('constout=[null];');
    expect(A).toContain('returnout[0]||null;');
    expect(A).toContain('rangeBuf.readBigInt64LE(0)');
    expect(A).toContain('rectBuf.readDoubleLE(0)');
  });

  it('is fused, because FFI cannot be caught', () => {
    expect(A).toContain('_armFuse();');
    expect(A).toContain('_dead=true;');
    expect(A).toContain('constFUSE_SETTLE_PROBES=8;');
    expect(A).toContain('if(_armed&&++_returned>=FUSE_SETTLE_PROBES){_clearFuse();_armed=false;}');
    expect(A).toContain('if(!_armed&&_returned<FUSE_SETTLE_PROBES){_armFuse();_armed=true;}');
    expect(A).toContain('if(raw!==ver){_clearFuse();returnfalse;}');
  });

  it('AX first, then a gesture-placed dot — and NO clipboard on highlight', () => {
    expect(MD).toContain("require('../lib/macSelection').readSelection()");
    const iAxBlock = MD.indexOf("if(_isMac&&!endRect&&source!=='scroll'){");
    const iFallback = MD.indexOf("if(_isMac&&!macSelected&&!endRect&&source!=='scroll'&&_axUnreadable&&_gesturePoint&&_pointHasText===true){");
    expect(iAxBlock).toBeGreaterThan(-1);
    expect(iFallback, 'the gesture fallback comes after the AX probe').toBeGreaterThan(iAxBlock);
    expect(MD).toContain('if(ax&&ax.unreadable){_axUnreadable=true;');
    const fb = MD.slice(iFallback, iFallback + 420);
    expect(fb).toContain("const_g=dragEnd(_dragFrom,_gesturePoint);endRect={endX:_g.x,centerY:_g.y,source:'gesture'};");
    expect(fb).toContain('_pendingSelectionRead=true;');
    expect(fb).not.toContain('_readSelectedText(');
    expect(MD).toContain('constend=macSelectionEnd(ax,{source,from:_dragFrom,to:_gesturePoint,window:_endContext(source).window});');
    expect(MD).toContain('if(end)endRect={endX:end.x,centerY:end.y,source:end.via};');
  });

  it('ships in the packaged app', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(shipsPattern('lib/**/*.js')).toBe(true);
  });
});

describe('editable vs read-only, on macOS', () => {
  const AX = read('lib', 'macSelection.js');
  const A = squeeze(AX);
  const MD = squeeze(read('ipc', 'magicDot.js'));

  it('asks CAN I WRITE THIS, not what does it look like', () => {
    expect(A).toContain("ax.func('AXUIElementIsAttributeSettable','int',['void*','void*','void*'])");
    const fn = A.slice(A.indexOf('function_readEditable('), A.indexOf('functionreadSelection('));
    expect(fn.indexOf('_settable(focused,_kSelText)'), 'selection first')
      .toBeLessThan(fn.indexOf('_settable(focused,_kValue)'));
  });

  it('distinguishes "no" from "did not answer"', () => {
    const st = A.slice(A.indexOf('function_settable('), A.indexOf('constEDITABLE_ROLES'));
    expect(st).toContain('if(err!==0)returnnull;');
    expect(st).toContain('returnout[0]!==0;');
    const fn = A.slice(A.indexOf('function_readEditable('), A.indexOf('functionreadSelection('));
    expect(fn).toContain('if(sel===false||val===false)returnfalse;');
    expect(fn.indexOf('EDITABLE_ROLES.test')).toBeGreaterThan(fn.indexOf('if(sel===false||val===false)returnfalse;'));
  });

  it('releases the role ref it borrows for the fallback', () => {
    const fn = A.slice(A.indexOf('function_readEditable('), A.indexOf('functionreadSelection('));
    expect(fn).toContain('finally{_release(roleRef);}');
  });

  it('rides along with the text, on the same focused element', () => {
    expect(A).toContain('consteditable=_readEditable(focused);');
    expect(A).toContain("return{text,editable,endX:Math.round(x+w),centerY:Math.round(y+h/2),via:'range'};");
    expect(A).not.toContain('return{text,endX:null,centerY:null};');
  });

  it('reaches the picker synchronously, before it can read a stale value', () => {
    expect(MD).toContain("if(typeof ax.editable==='boolean'){".replace(/ /g, ''));
    expect(MD).toContain('_isEditable=ax.editable;');
    expect(MD).toContain('_editablePromise=Promise.resolve(_isEditable);');
    expect(MD).toContain('return{prompts:cached,editable:_isEditable};');
  });
});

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
    expect(QUICKDOT_REOPEN_GRACE_MS).toBeGreaterThan(220);
    expect(QUICKDOT_REOPEN_GRACE_MS).toBeLessThanOrEqual(2000);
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
