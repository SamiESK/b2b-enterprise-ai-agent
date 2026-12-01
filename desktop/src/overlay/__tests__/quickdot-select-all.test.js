import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── QuickDot on Cmd+A (macOS) / Ctrl+A (Windows) ────────────────────────────
//
// "it seems to only show the dot when i either click and drag and highlight
// text then let go, and if i double click something. but not if I do a
// CMD + A."
//
// The select-all summon path (_onSelectAllSummon → _checkSelection('ctrla'))
// already existed and was already safe — _checkSelection's AX
// positive-proof-of-text requirement (see quickdot-mac.test.js /
// quickdot-selection-evidence.test.js) gates 'ctrla' exactly like every other
// source, so a select-all over an icon, empty space, or an empty field shows
// nothing. The bug was one level up: the keydown/keyup tracking only ever
// watched Ctrl (_ctrlDown), so the summon could fire on Windows but never on
// macOS, where Select All is Cmd+A, not Ctrl+A. This pins that the trigger is
// now resolved PER PLATFORM rather than hardcoded to Ctrl.
//
// META_CODES was first wired up as {125, 126} — plausible-looking numbers
// that never matched a real Cmd keypress on any machine, so the platform
// check above was correct but silently dead. Confirmed live via a temporary
// debug log: a real Cmd key reports keycode 3675. PC/AT scancode set 1 has no
// plain-byte code for either Windows/Cmd key, only the extended E0 5B / E0 5C
// — unlike Ctrl/Alt, which are unextended on the left — so both sides use
// libuiohook's +0x0E00(3584) extension offset: Meta_L=3584+0x5B=3675,
// Meta_R=3584+0x5C=3676.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('select-all summon resolves its modifier per platform', () => {
  const MD = read('ipc', 'magicDot.js');
  const S = squeeze(MD);

  it('tracks Meta (Cmd/Win) alongside Ctrl, on both keydown and keyup, with the CONFIRMED-LIVE keycodes', () => {
    // Not {125, 126} — that pair never matched a real keypress. See the
    // header comment for how 3675/3676 were derived and confirmed.
    expect(S).toContain('constMETA_CODES=newSet([3675,3676]);');
    expect(S).not.toContain('newSet([125,126])');
    expect(S).toContain('let_ctrlDown=false,_altDown=false,_metaDown=false;');
    // keyup clears it
    const keyup = S.slice(S.indexOf("uIOhook.on('keyup',"), S.indexOf("uIOhook.on('keyup',") + 300);
    expect(keyup).toContain('if(META_CODES.has(e.keycode))_metaDown=false;');
    // keydown sets it
    const keydown = S.slice(S.indexOf("uIOhook.on('keydown',"), S.indexOf("uIOhook.on('keydown',") + 300);
    expect(keydown).toContain('if(META_CODES.has(e.keycode))_metaDown=true;');
  });

  it('the trigger is _isMac ? _metaDown : _ctrlDown — never a hardcoded Ctrl check', () => {
    expect(S).toContain('constselectAllDown=_isMac?_metaDown:_ctrlDown;');
    expect(S).toContain('if(selectAllDown&&!_altDown&&e.keycode===VC_A){');
    // Windows behavior is unchanged: _ctrlDown is still the one and only thing
    // CTRL_CODES ever feeds, so a platform swap could not silently drop it.
    expect(S).toContain('constCTRL_CODES=newSet([29,3613]);');
  });

  it('summons through the SAME safety-checked path as a drag/double-click', () => {
    // No new selection logic was introduced — the fix wires the existing,
    // already-safe pathway to fire on macOS, reusing _checkSelection's
    // positive-proof-of-text gate (readable-but-empty or non-text → no dot).
    expect(S).toContain("function_onSelectAllSummon(){");
    expect(S).toContain("_selectionTimer=setTimeout(()=>_checkSelection('ctrla'),SELECTION_DELAY_MS);");
    // No stale reference to the old Ctrl-only function name remains anywhere.
    expect(S).not.toContain('_onCtrlASelectAll');
  });
});
