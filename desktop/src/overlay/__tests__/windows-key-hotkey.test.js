import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('shortcut-recorder.js captures the Meta/Windows key per platform', () => {
  const SRC = read('src', 'overlay', 'shortcut-recorder.js');
  const S = squeeze(SRC);

  it('stores "Command" on macOS, "Meta" everywhere else — never a hardcoded "Command"', () => {
    expect(S).toContain("elseif(e.code.startsWith('Meta'))modName=_isMac?'Command':'Meta';");
  });

  it('checks the real platform rather than assuming macOS', () => {
    expect(S).toContain("const_isMac=window.electronAPI?.platform==='darwin';");
  });

  it('recognizes BOTH "Command" and "Meta" as modifiers everywhere a modifier list exists', () => {
    expect(S).toContain("constMOD_NAMES=['Ctrl','Shift','Alt','Command','Meta'];");
    expect(S.match(/\['Ctrl','Shift','Alt','Command'\]/g)).toBeNull();
    expect(S).toContain('constmods=MOD_NAMES,m=[],k=[];');
    expect(S).toContain('constmods=newSet(MOD_NAMES);');
  });
});

describe("shortcut-recorder.js's live display translates Meta, without touching what gets saved", () => {
  const SRC = read('src', 'overlay', 'shortcut-recorder.js');
  const S = squeeze(SRC);

  it('fmtPartsDisplay exists as a SEPARATE function from the canonical fmtParts', () => {
    expect(S).toContain('functionfmtPartsDisplay(){');
    const fn = S.slice(S.indexOf('functionfmtPartsDisplay(){'), S.indexOf('functionfmtPartsDisplay(){') + 300);
    expect(fn).toContain("map(p=>soloLabelForToken(p,_isMac)||(p==='Meta'?'Win':p))");
  });

  it('every scDisplay update uses the translated formatter, never the raw one', () => {
    expect(S.match(/\$\('scDisplay'\)\.textContent=fmtParts\(\)/g)).toBeNull();
    expect(S.match(/\$\('scDisplay'\)\.textContent=fmtPartsDisplay\(\)/g)?.length).toBe(5);
  });

  it('the SAVED string still comes from the untranslated fmtParts — "Win" must never be written to storage', () => {
    expect(S.match(/fmtParts\(\)\.replace\(\/\\\+\/g,'\+'\)/g)?.length).toBe(2);
  });
});

describe('lib/shortcuts.js no longer collapses "meta" into the Mac-only "Command" token', () => {
  const SRC = read('lib', 'shortcuts.js');
  const S = squeeze(SRC);

  it("toElectronAccelerator keeps 'meta' as Electron's real cross-platform token", () => {
    const fn = S.slice(S.indexOf('functiontoElectronAccelerator(str){'), S.indexOf('functiontoElectronAccelerator(str){') + 900);
    expect(fn).toContain("if(k==='cmd'||k==='command')return'Command';");
    expect(fn).toContain("if(k==='meta'||k==='win'||k==='super')return'Meta';");
    expect(fn).not.toContain("if(k==='cmd'||k==='command'||k==='meta')return'Command';");
  });

  it("the uiohook fallback path already matched on the real event's metaKey, unaffected by this bug", () => {
    expect(S).toContain("meta:m.has('meta')||m.has('cmd')||m.has('command')");
    const fn = S.slice(S.indexOf('functionmodsMatch(parsed,ev)'), S.indexOf('functionmodsMatch(parsed,ev)') + 700);
    expect(fn).toContain('meta:!!ev.metaKey');
  });
});
