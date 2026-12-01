import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

const MD  = read('ipc', 'magicDot.js');
const SEL = read('lib', 'macSelection.js');

/**
 * "I can click on anything anywhere and the quickdot will appear."
 *
 * The dot is supposed to mean "you have selected some text". On macOS it came
 * to mean "you double-clicked", because of one over-generous fallback:
 *
 *   readSelection() answers three ways — real text, null (a readable field
 *   that is genuinely empty), or {unreadable} (cannot see it from here). On
 *   {unreadable} magicDot.js treated ANY drag-or-double-click as a probable
 *   selection and placed the dot at the release point with no evidence at all.
 *
 * And {unreadable} was the COMMON answer, not the rare one: web content —
 * every browser, every Electron app — does not implement AXSelectedText.
 * So a double-click on a Dock icon, a Finder file, an image or empty desktop
 * popped a dot just as readily as one on a paragraph.
 *
 * Two changes, and this file pins both:
 *   1. Ask web content the way it actually answers — AXSelectedTextMarkerRange
 *      — so browsers become definitive instead of unreadable.
 *   2. When it is STILL unreadable, require the thing under the cursor to be
 *      capable of holding text before trusting the gesture.
 */
describe('web content answers with a marker range, not AXSelectedText', () => {
  it('falls back to AXSelectedTextMarkerRange before declaring the selection unreadable', () => {
    const S = squeeze(SEL);
    // The order matters: AXSelectedText first (native fields), markers second.
    const at = S.indexOf('cfText=_copyAttr(focused,_kSelText);');
    expect(at, 'the native path is still tried first').toBeGreaterThan(-1);
    const after = S.slice(at);
    expect(after).toContain('constmarked=_readMarkerSelection(focused);');
    expect(after).toContain('if(marked!==undefined)returnmarked;');
    // …and only then give up.
    expect(after.indexOf('constmarked=_readMarkerSelection(focused);'))
      .toBeLessThan(after.indexOf('return{unreadable:true};'));
  });

  it('turns an empty marker selection into a DEFINITIVE "nothing selected"', () => {
    // This is what stops a double-click on a browser's empty margin from
    // popping a dot: the web area answered, and it said there is no text.
    const S = squeeze(SEL);
    const fn = S.slice(S.indexOf('function_readMarkerSelection('), S.indexOf('constTEXTY_ROLES'));
    expect(fn).toContain('if(!text)returnnull;');
    // `undefined` is reserved for "this element does not speak markers", so the
    // caller keeps its own answer rather than inventing one.
    expect(fn).toContain('if(!range)returnundefined;');
  });

  it('uses the marker bounds only for a single-line selection', () => {
    // The parameterized bounds are the range's BOUNDING BOX. For a selection
    // that wraps, its right edge is the end of the widest line — nowhere near
    // where the text stops, which is the confidently-wrong placement this
    // module exists to avoid.
    const S = squeeze(SEL);
    const fn = S.slice(S.indexOf('function_readMarkerSelection('), S.indexOf('constTEXTY_ROLES'));
    expect(fn).toContain('h>0&&h<60');
  });

  it('releases every CF ref it copies — this runs on every selection', () => {
    const fn = SEL.slice(SEL.indexOf('function _readMarkerSelection('), SEL.indexOf('const TEXTY_ROLES'));
    expect(fn).toMatch(/finally\s*\{[\s\S]*_release\(axRect\);[\s\S]*_release\(cfText\);[\s\S]*_release\(range\);/);
  });
});

describe('a gesture is not evidence of a selection on its own', () => {
  it('pointIsTexty is three-valued; the caller requires a POSITIVE true', () => {
    const S = squeeze(SEL);
    expect(S).toContain('functionpointIsTexty(x,y){');
    // null when it cannot ask (no grant, no answer). The caller does NOT treat
    // null as "there is text" — see the gate test below.
    expect(S).toContain('if(!_init())returnnull;');
    expect(S).toContain('if(!_AXIsProcessTrusted())returnnull;');
    expect(S).toContain('returnTEXTY_ROLES.test(role);');
    expect(SEL).toMatch(/module\.exports = \{[^}]*pointIsTexty[^}]*\}/);
  });

  it('allows ONLY leaf text roles — containers over blank space are rejected', () => {
    // The first version also allowed Group/ScrollArea/List/Cell/Row/WebArea/
    // Unknown, which is what the deepest element resolves to over the EMPTY
    // part of nearly every window — so a drag or double-click on blank space
    // still passed as "texty". Blank chrome resolves to a container; only
    // actual selectable text resolves to one of these leaf roles.
    const roles = /const TEXTY_ROLES = \/\^AX\(([^)]*)\)\$\//.exec(SEL);
    expect(roles, 'TEXTY_ROLES is declared').toBeTruthy();
    const allowed = roles[1].split('|');
    for (const r of ['StaticText', 'TextField', 'TextArea', 'ComboBox', 'SearchField']) {
      expect(allowed, `${r} is selectable text`).toContain(r);
    }
    // The containers that made empty space read as text, and non-text targets.
    for (const r of ['Group', 'ScrollArea', 'List', 'Cell', 'Row', 'Unknown', 'WebArea',
      'Image', 'Button', 'Icon', 'DockItem', 'MenuItem', 'CheckBox']) {
      expect(allowed, `${r} is not selectable text`).not.toContain(r);
    }
  });

  it('the gesture fallback requires pointIsTexty === true, not merely not-false', () => {
    const S = squeeze(MD);
    // Probes the release point, and both corners of a drag's bounds.
    expect(S).toContain('constanswers=probe.map((p)=>ax.pointIsTexty(p.x,p.y));');
    expect(S).toContain('if(answers.some((a)=>a===true))_pointHasText=true;');
    // The gate demands a positive true — null (cannot tell / no grant) shows
    // nothing. `!== false` would let a guess through, which was the bug.
    expect(S).toContain('&&_pointHasText===true){');
    expect(S, 'the permissive not-false gate is gone').not.toContain('&&_pointHasText!==false');
  });

  it('a drag probes BOTH ends, so a selection touching text at either shows', () => {
    const S = squeeze(MD);
    expect(S).toContain('if(_selectionBounds){');
    expect(S).toContain('probe.push({x:_selectionBounds.leftX,y:_selectionBounds.topY});');
    expect(S).toContain('probe.push({x:_selectionBounds.rightX,y:_selectionBounds.bottomY});');
  });

  it('logs why it declined, distinguishing "no text" from "no Accessibility grant"', () => {
    // A dot that stops appearing is otherwise indistinguishable from one that
    // failed. If it went quiet everywhere, the log says whether it is the
    // grant — the one thing the user has to fix themselves.
    expect(MD).toMatch(/\[magic-dot\] no dot — no selectable text at the gesture/);
    expect(MD).toMatch(/check Accessibility grant/);
  });
});
