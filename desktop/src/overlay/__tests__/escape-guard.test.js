import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const SHORT   = read('lib/shortcuts.js');
const FLOAT   = read('floating-btn.js');
const PILL    = read('ipc/pill.js');
const PRELOAD = read('preload-strip.js');


describe('Escape is claimed only while the mic is live', () => {
  it('arms and disarms through globalShortcut, which is the API that suppresses', () => {
    expect(SHORT).toMatch(/function armEscapeGuard\(\)/);
    expect(SHORT).toMatch(/function disarmEscapeGuard\(\)/);
    expect(SHORT).toMatch(/globalShortcut\.register\('Escape'/);
    expect(SHORT).toMatch(/globalShortcut\.unregister\('Escape'\)/);
    expect(SHORT).toMatch(/armEscapeGuard,\n\s*disarmEscapeGuard,/);
  });

  it('arms at the renderer\'s ONE recording entry', () => {
    expect((PILL.match(/send\('pill-start-recording'/g) || []).length
      + (PILL.match(/send\("pill-start-recording"/g) || []).length).toBeGreaterThan(1);
    const at = FLOAT.indexOf('onStartRecording((config = {})');
    const entry = FLOAT.slice(at, FLOAT.indexOf('startRec();', at) + 'startRec();'.length);
    expect(entry).toMatch(/armEscapeGuard\(\);/);
    expect(entry.indexOf('armEscapeGuard()')).toBeLessThan(entry.indexOf('startRec()'));
  });

  it('releases the instant the mic stops, not when the pill goes idle', () => {
    const stop = FLOAT.slice(FLOAT.indexOf('rec.onstop = async () => {'), FLOAT.indexOf('rec.onstop = async () => {') + 900);
    expect(stop).toMatch(/disarmEscapeGuard\(\);/);
    expect(stop.indexOf('disarmEscapeGuard()'), 'before any await')
      .toBeLessThan(stop.indexOf('await _lastChunkPromise'));
  });

  it('also releases on the paths that never reach rec.onstop', () => {
    const rti = FLOAT.slice(FLOAT.indexOf('function returnToIdle() {'), FLOAT.indexOf('cancelBtn.addEventListener'));
    expect(rti).toMatch(/disarmEscapeGuard\(\);/);
  });

  it('is wired end to end', () => {
    expect(PRELOAD).toMatch(/armEscapeGuard:\s+\(\) => ipcRenderer\.send\("escape-guard:arm"\)/);
    expect(PRELOAD).toMatch(/disarmEscapeGuard:\s+\(\) => ipcRenderer\.send\("escape-guard:disarm"\)/);
    expect(PILL).toMatch(/ipcMain\.on\("escape-guard:arm"/);
    expect(PILL).toMatch(/ipcMain\.on\("escape-guard:disarm"/);
  });
});

describe('it cannot leave the user without an Escape key', () => {
  it('self-releases if a recording never reports its end', () => {
    const m = SHORT.match(/const ESC_GUARD_MAX_MS = ([^;]+);/);
    expect(m, 'named, not a magic number').toBeTruthy();
    expect(SHORT).toMatch(/_escGuardSafety = setTimeout\(\(\) => \{[\s\S]*?disarmEscapeGuard\(\);/);
  });

  it('survives a settings save wiping every registration', () => {
    const reg = SHORT.slice(SHORT.indexOf('globalShortcut.unregisterAll();'), SHORT.indexOf('globalShortcut.unregisterAll();') + 600);
    expect(reg).toMatch(/_escGuardArmed = false;/);
    expect(reg).toMatch(/if \(state\.floatingPillRecording\) armEscapeGuard\(\);/);
  });

  it('says so when it cannot claim the key, rather than failing silently', () => {
    const fn = SHORT.slice(SHORT.indexOf('function armEscapeGuard()'), SHORT.indexOf('function disarmEscapeGuard()'));
    expect(fn).toMatch(/if \(!ok\)/);
    expect(fn).toMatch(/console\.warn/);
  });

  it('keeps the uiohook path as the fallback', () => {
    expect(SHORT).toMatch(/if \(e\.keycode === UiohookKey\.Escape\) \{\s*\n\s*cancelViaEscape\('uiohook'\);/);
  });

  it('de-duplicates the two paths, which can both see one press', () => {
    const fn = SHORT.slice(SHORT.indexOf('function cancelViaEscape('), SHORT.indexOf('function cancelViaEscape(') + 400);
    expect(fn).toMatch(/if \(now - _lastEscCancel < 250\) return;/);
    expect(fn).toMatch(/_lastEscCancel = now;/);
  });

  it('kept the stream teardown the old handler did', () => {
    const fn = SHORT.slice(SHORT.indexOf('function cancelViaEscape('), SHORT.indexOf('function armEscapeGuard()'));
    expect(fn).toMatch(/send\('pill-cancel-via-escape'\)/);
    expect(fn).toMatch(/state\.activeAiStreamAborted = true;/);
    expect(fn).toMatch(/state\.aiStreamAbortedTurn = state\.pillTurnSeq;/);
    expect(fn).toMatch(/activeAiStreamReq\).*destroy|destroy\(\)/s);
  });
});
