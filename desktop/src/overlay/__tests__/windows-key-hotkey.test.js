import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── Binding the Windows key as a hotkey modifier ────────────────────────────
//
// "I can't seem to hotkey the windows button" (Windows user, main/dictation/
// strip-toggle shortcut recorder — src/overlay/shortcut-recorder.js).
//
// Root cause, confirmed by tracing the full capture -> registration path:
// shortcut-recorder.js's Meta capture stored 'Command' UNCONDITIONALLY,
// regardless of platform — correct on macOS, wrong on Windows/Linux. That
// string then reached lib/shortcuts.js's toElectronAccelerator(), which
// ALSO collapsed 'meta' into 'Command' — so even a correctly-stored "Meta"
// string would have been rewritten back to "Command" there.
//
// Neither failure throws or logs anything: Electron accepts "Command" as a
// valid-but-INERT accelerator token on Windows (it's documented Mac-only),
// so globalShortcut.register('Command+X', ...) typically returns true while
// silently registering just the bare key with no modifier at all — worse
// than an outright failure, since nothing ever falls back to the
// (already-correct) uiohook path that checks ev.metaKey directly.
//
// quickdot.js's own separate preset-shortcut recorder already got this right
// (see quickdot-select-all.test.js) — its comment there is exactly what this
// pins for the shared recorder too: 'Meta' is Electron's real cross-platform
// token (Cmd on macOS, the Windows key elsewhere) and must never be
// collapsed into the Mac-only 'Command'.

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
    // One shared list, not four separately-maintained copies that could
    // drift (which is exactly how this bug could recur for a NEW recognizer
    // added later without remembering to include the Windows-side name).
    expect(S).toContain("constMOD_NAMES=['Ctrl','Shift','Alt','Command','Meta'];");
    // fmtParts, isBareKey, the keydown handler's "clear stale parts", and the
    // mousedown handler all read from it — no stray literal ['Ctrl',...,
    // 'Command'] array survives anywhere.
    expect(S.match(/\['Ctrl','Shift','Alt','Command'\]/g)).toBeNull();
    expect(S).toContain('constmods=MOD_NAMES,m=[],k=[];');
    expect(S).toContain('constmods=newSet(MOD_NAMES);');
  });
});

// ── The RECORDER'S OWN DISPLAY must not show the raw "Meta" token either ────
//
// "when I hit the Windows key... in the settings for command mode and
// dictation. It doesn't say Windows or, like, Win... It says meta for some
// reason." — the capture fix above made 'Meta' the correct STORED value on
// Windows, but fmtParts() (used for both the live modal display AND the
// final saved string) was never split from a display-only translation, so
// the raw token leaked straight into the UI the user actually reads.
describe("shortcut-recorder.js's live display translates Meta, without touching what gets saved", () => {
  const SRC = read('src', 'overlay', 'shortcut-recorder.js');
  const S = squeeze(SRC);

  it('fmtPartsDisplay exists as a SEPARATE function from the canonical fmtParts', () => {
    expect(S).toContain('functionfmtPartsDisplay(){');
    const fn = S.slice(S.indexOf('functionfmtPartsDisplay(){'), S.indexOf('functionfmtPartsDisplay(){') + 300);
    // (a solo key's name first: "RightOption" shows as "Right Option", lib/soloKey.js)
    expect(fn).toContain("map(p=>soloLabelForToken(p,_isMac)||(p==='Meta'?'Win':p))");
  });

  it('every scDisplay update uses the translated formatter, never the raw one', () => {
    expect(S.match(/\$\('scDisplay'\)\.textContent=fmtParts\(\)/g)).toBeNull();
    expect(S.match(/\$\('scDisplay'\)\.textContent=fmtPartsDisplay\(\)/g)?.length).toBe(5);   // + the solo key's release, + Fn's
  });

  it('the SAVED string still comes from the untranslated fmtParts — "Win" must never be written to storage', () => {
    // closeSCModal's save path and updatePresetShortcut's rebuild both do
    // `fmtParts().replace(/ \+ /g, '+')` — exactly twice, both untranslated.
    expect(S.match(/fmtParts\(\)\.replace\(\/\\\+\/g,'\+'\)/g)?.length).toBe(2);
  });
});

describe('lib/shortcuts.js no longer collapses "meta" into the Mac-only "Command" token', () => {
  const SRC = read('lib', 'shortcuts.js');
  const S = squeeze(SRC);

  it("toElectronAccelerator keeps 'meta' as Electron's real cross-platform token", () => {
    const fn = S.slice(S.indexOf('functiontoElectronAccelerator(str){'), S.indexOf('functiontoElectronAccelerator(str){') + 900);
    expect(fn).toContain("if(k==='cmd'||k==='command')return'Command';");
    // 'win' / 'super' are the same Windows key and share the mapping.
    expect(fn).toContain("if(k==='meta'||k==='win'||k==='super')return'Meta';");
    // The old single-line collapse that folded all three into one wrong answer.
    expect(fn).not.toContain("if(k==='cmd'||k==='command'||k==='meta')return'Command';");
  });

  it("the uiohook fallback path already matched on the real event's metaKey, unaffected by this bug", () => {
    // Confirms the fallback (modsMatch) was always correct — the bug was
    // purely that globalShortcut.register('Command+X', ...) succeeded
    // (silently wrong) on Windows, so this correct fallback was never reached.
    // (modsMatch's own inline mod-resolution was later factored out into the
    // shared _normalizeModRequirement — see push-to-talk-chord.test.js — but
    // the synonym set itself, and the metaKey comparison, are unchanged.)
    expect(S).toContain("meta:m.has('meta')||m.has('cmd')||m.has('command')");
    const fn = S.slice(S.indexOf('functionmodsMatch(parsed,ev)'), S.indexOf('functionmodsMatch(parsed,ev)') + 700);
    expect(fn).toContain('meta:!!ev.metaKey');
  });
});
