import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('select-all summon resolves its modifier per platform', () => {
  const MD = read('ipc', 'magicDot.js');
  const S = squeeze(MD);

  it('tracks Meta (Cmd/Win) alongside Ctrl, on both keydown and keyup, with the CONFIRMED-LIVE keycodes', () => {
    expect(S).toContain('constMETA_CODES=newSet([3675,3676]);');
    expect(S).not.toContain('newSet([125,126])');
    expect(S).toContain('let_ctrlDown=false,_altDown=false,_metaDown=false;');
    const keyup = S.slice(S.indexOf("uIOhook.on('keyup',"), S.indexOf("uIOhook.on('keyup',") + 300);
    expect(keyup).toContain('if(META_CODES.has(e.keycode))_metaDown=false;');
    const keydown = S.slice(S.indexOf("uIOhook.on('keydown',"), S.indexOf("uIOhook.on('keydown',") + 300);
    expect(keydown).toContain('if(META_CODES.has(e.keycode))_metaDown=true;');
  });

  it('the trigger is _isMac ? _metaDown : _ctrlDown — never a hardcoded Ctrl check', () => {
    expect(S).toContain('constselectAllDown=_isMac?_metaDown:_ctrlDown;');
    expect(S).toContain('if(selectAllDown&&!_altDown&&e.keycode===VC_A){');
    expect(S).toContain('constCTRL_CODES=newSet([29,3613]);');
  });

  it('summons through the SAME safety-checked path as a drag/double-click', () => {
    expect(S).toContain("function_onSelectAllSummon(){");
    expect(S).toContain("_selectionTimer=setTimeout(()=>_checkSelection('ctrla'),SELECTION_DELAY_MS);");
    expect(S).not.toContain('_onCtrlASelectAll');
  });
});
