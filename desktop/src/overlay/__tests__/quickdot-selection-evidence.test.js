import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

const MD  = read('ipc', 'magicDot.js');
const SEL = read('lib', 'macSelection.js');

describe('web content answers with a marker range, not AXSelectedText', () => {
  it('falls back to AXSelectedTextMarkerRange before declaring the selection unreadable', () => {
    const S = squeeze(SEL);
    const at = S.indexOf('cfText=_copyAttr(focused,_kSelText);');
    expect(at, 'the native path is still tried first').toBeGreaterThan(-1);
    const after = S.slice(at);
    expect(after).toContain('constmarked=_readMarkerSelection(focused);');
    expect(after).toContain('if(marked!==undefined)returnmarked;');
    expect(after.indexOf('constmarked=_readMarkerSelection(focused);'))
      .toBeLessThan(after.indexOf('return{unreadable:true};'));
  });

  it('turns an empty marker selection into a DEFINITIVE "nothing selected"', () => {
    const S = squeeze(SEL);
    const fn = S.slice(S.indexOf('function_readMarkerSelection('), S.indexOf('constTEXTY_ROLES'));
    expect(fn).toContain('if(!text)returnnull;');
    expect(fn).toContain('if(!range)returnundefined;');
  });

  it('uses the marker bounds only for a single-line selection', () => {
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
    expect(S).toContain('if(!_init())returnnull;');
    expect(S).toContain('if(!_AXIsProcessTrusted())returnnull;');
    expect(S).toContain('returnTEXTY_ROLES.test(role);');
    expect(SEL).toMatch(/module\.exports = \{[^}]*pointIsTexty[^}]*\}/);
  });

  it('allows ONLY leaf text roles — containers over blank space are rejected', () => {
    const roles = /const TEXTY_ROLES = \/\^AX\(([^)]*)\)\$\//.exec(SEL);
    expect(roles, 'TEXTY_ROLES is declared').toBeTruthy();
    const allowed = roles[1].split('|');
    for (const r of ['StaticText', 'TextField', 'TextArea', 'ComboBox', 'SearchField']) {
      expect(allowed, `${r} is selectable text`).toContain(r);
    }
    for (const r of ['Group', 'ScrollArea', 'List', 'Cell', 'Row', 'Unknown', 'WebArea',
      'Image', 'Button', 'Icon', 'DockItem', 'MenuItem', 'CheckBox']) {
      expect(allowed, `${r} is not selectable text`).not.toContain(r);
    }
  });

  it('the gesture fallback requires pointIsTexty === true, not merely not-false', () => {
    const S = squeeze(MD);
    expect(S).toContain('constanswers=probe.map((p)=>ax.pointIsTexty(p.x,p.y));');
    expect(S).toContain('if(answers.some((a)=>a===true))_pointHasText=true;');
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
    expect(MD).toMatch(/\[magic-dot\] no dot — no selectable text at the gesture/);
    expect(MD).toMatch(/check Accessibility grant/);
  });
});
