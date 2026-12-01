import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── Modifier-only "chord" hotkeys (Push to talk / Hands-free) ──────────────
//
// "i still cant make windows hotkey a option like win+alt also ctrl+alt
// wont allow me either" ... "if wispr flow is able to do it, it is not a OS
// limitation." — confirmed correct. globalShortcut/RegisterHotKey genuinely
// cannot register a modifier-only combo (there is no OS-level way to ask for
// "just hold these keys"), but that's a reason to skip that API for this
// case, not a reason the FEATURE is impossible. Wispr does exactly that:
// bypasses the OS hotkey registry and watches raw modifier state directly.
//
// lib/shortcuts.js already ran a uiohook keyboard hook and already tracked
// live modifier state (_mods, updateModState) for other reasons (the
// Ctrl+C/V coordination, the existing keycode-based hotkey dispatch). This
// adds a SEPARATE watcher on top of that same state: a chord ENGAGES the
// instant exactly the required modifiers become held and DISENGAGES the
// moment any lift, independent of globalShortcut entirely. Scoped to
// main/dict only (both push-to-talk and hands-free voice modes apply to
// both) — 'strip' is a plain toggle hotkey with no engage/disengage handling
// and would silently never fire a chord.
//
// Requires a live Electron main process + uiohook, like every other test on
// this file (see escape-guard.test.js's own note) — source-shape assertions.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

const SRC = read('lib', 'shortcuts.js');
const S = squeeze(SRC);

describe('parseHotkeyStr accepts a modifier-only chord instead of rejecting it', () => {
  it('returns a distinguishable shape (keycode: null, mouseButton: null) rather than null', () => {
    const fn = S.slice(S.indexOf('functionparseHotkeyStr(str){'), S.indexOf('functionparseHotkeyStr(str){') + 900);
    expect(fn).toContain("if(!keycode&&!mouseButton){");
    expect(fn).toContain('returnmods.size>0?{mods,keycode:null,mouseButton:null}:null;');
  });

  it('still returns null outright for a genuinely empty/unparseable string (zero mods too)', () => {
    // The empty-string guard at the top, unchanged.
    expect(S).toContain("if(!str||typeofstr!=='string')returnnull;");
  });
});

describe('one shared modifier-synonym resolver, not three separate copies', () => {
  it('_normalizeModRequirement exists and both modsMatch and _canonicalHotkey read from it', () => {
    expect(S).toContain('function_normalizeModRequirement(m){');
    const modsMatchFn = S.slice(S.indexOf('functionmodsMatch(parsed,ev){'), S.indexOf('functionmodsMatch(parsed,ev){') + 400);
    expect(modsMatchFn).toContain('constneed=_normalizeModRequirement(parsed.mods);');
    const canonFn = S.slice(S.indexOf('function_canonicalHotkey(str){'), S.indexOf('function_canonicalHotkey(str){') + 400);
    expect(canonFn).toContain('constneed=_normalizeModRequirement(parsed.mods);');
  });

  it('a chord (no keycode) still gets a distinct canonical suffix, so duplicate detection compares mod sets correctly', () => {
    const canonFn = S.slice(S.indexOf('function_canonicalHotkey(str){'), S.indexOf('function_canonicalHotkey(str){') + 500);
    expect(canonFn).toContain("parsed.mouseButton!==null?`mouse${parsed.mouseButton}`:`k${parsed.keycode}`");
  });
});

describe('validateHotkey: chords are scoped to main/dict and need at least two modifiers', () => {
  it('rejects a chord for any target outside main/dict', () => {
    expect(S).toContain("constCHORD_CAPABLE_TARGETS=newSet(['main','dict']);");
    const fn = S.slice(S.indexOf('functionvalidateHotkey(store,targetId,candidateStr){'), S.indexOf('functionvalidateHotkey(store,targetId,candidateStr){') + 900);
    expect(fn).toContain('if(!CHORD_CAPABLE_TARGETS.has(targetId)){');
  });

  it('rejects a single bare modifier (too easy to trigger by accident) even for a chord-capable target', () => {
    const fn = S.slice(S.indexOf('functionvalidateHotkey(store,targetId,candidateStr){'), S.indexOf('functionvalidateHotkey(store,targetId,candidateStr){') + 900);
    expect(fn).toContain('if(_preParsed.mods.size<2){');
  });

  it('skips the globalShortcut OS-availability probe for a chord — it was never going to be registered that way', () => {
    const anchor = "constparsed=parseHotkeyStr(normalizeShortcutTypo(candidateStr));";
    const fn = S.slice(S.lastIndexOf(anchor), S.lastIndexOf(anchor) + 400);
    // …and for a solo key (one right-side modifier, lib/soloKey.js), watched the same way.
    expect(fn).toContain('if(parsed&&parsed.mouseButton===null&&!_isChordOnly&&!parsed.solo){');
  });
});

describe('the chord watcher: engage on exact match, disengage the instant it breaks', () => {
  it('_chordMatches compares against the SAME live _mods state updateModState already maintains', () => {
    const fn = S.slice(S.indexOf('function_chordMatches(need){'), S.indexOf('function_chordMatches(need){') + 200);
    expect(fn).toContain('need.ctrl===_mods.ctrl');
    expect(fn).toContain('need.meta===_mods.meta');
  });

  it('fires onEngage/onDisengage only on the TRANSITION, not on every check while state is unchanged', () => {
    const fn = S.slice(S.indexOf('function_checkChordWatchers(){'), S.indexOf('function_checkChordWatchers(){') + 500);
    expect(fn).toContain('if(matches&&!w.engaged){w.engaged=true;');
    expect(fn).toContain('w.onEngage();');
    expect(fn).toContain('elseif(!matches&&w.engaged){w.engaged=false;');
    expect(fn).toContain('w.onDisengage();');
  });

  it('registerChordHotkey replaces any existing registration for the same slot rather than accumulating', () => {
    const fn = S.slice(S.indexOf('functionregisterChordHotkey('), S.indexOf('functionregisterChordHotkey(') + 300);
    expect(fn).toContain("_chordWatchers=_chordWatchers.filter(w=>w.id!==id);");
  });

  it('is suppressed while the user is recording a NEW shortcut, so recording one does not engage a stale watcher', () => {
    const keydown = S.slice(S.indexOf("uIOhook.on('keydown',"), S.indexOf("uIOhook.on('keydown',") + 400);
    expect(keydown).toContain('if(!state.shortcutCaptureActive)_checkChordWatchers();');
    const keyup = S.slice(S.indexOf("uIOhook.on('keyup',"), S.indexOf("uIOhook.on('keyup',") + 250);
    expect(keyup).toContain('if(!state.shortcutCaptureActive)_checkChordWatchers();');
  });
});

describe('registerShortcut routes a chord-only main/dict combo to the chord watcher, not globalShortcut', () => {
  it('clears chord watchers on every registerShortcut call, alongside the uiohook dispatch table', () => {
    // The REASSIGNMENT inside registerShortcut (not the `let _hotkeys = []`
    // module-level declaration, which "_hotkeys=[];" is also a substring of).
    const idx = S.indexOf("registerShortcut(store,");
    const fn = S.slice(idx, idx + 450);
    expect(fn).toContain('_hotkeys=[];clearChordHotkeys();');
  });

  // Both voice slots go through addVoiceHotkey, whose addHotkey routes a
  // chord-only shape (keycode and mouseButton both null) to the chord watcher.
  it('the main and dictation slots register through addVoiceHotkey', () => {
    expect(S).toContain("addVoiceHotkey('command','main',rawShortcut,mainParsed);");
    expect(S).toContain("addVoiceHotkey('dictation','dictation',rawDict,dictParsed);");
  });

  it('addHotkey sends a chord-only shape to the chord watcher, its engage the key going down and its disengage the key coming up', () => {
    const head = 'functionaddHotkey(id,rawStr,parsed,callback,{press,release,spoiled}={}){';
    expect(S.indexOf(head)).toBeGreaterThan(-1);
    const fn = S.slice(S.indexOf(head), S.indexOf(head) + 1400);
    expect(fn).toContain('if(parsed.mouseButton===null&&parsed.keycode===null){');
    expect(fn).toContain('registerChordHotkey(id,parsed.mods,()=>press(Date.now()),()=>release(Date.now()));');
    // …and still refuses one for anything that is not a voice hotkey.
    expect(fn).toContain('returnnull;');
  });
});

describe('a chord is held and double-tapped like any key (lib/voiceGesture.js)', () => {
  it('its release goes to the gesture, which ends a hold with the ptt-stop the pill already handles', () => {
    expect(S).toContain("onHoldEnd:({takeId,missed})=>{");
    expect(S).toContain("_toPill('ptt-stop',{t0:Date.now(),takeId});");
  });

  it('no voice mode decides it any more', () => {
    expect(S).not.toContain('_fireChordDisengage');
    expect(S).not.toContain("store.get('voiceMode'");
  });
});
