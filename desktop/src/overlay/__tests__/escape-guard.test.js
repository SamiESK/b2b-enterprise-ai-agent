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

/**
 * THE CARET WENT OUT ON ESCAPE.
 *
 * Cancel a dictation with Escape and the text field you were dictating into
 * loses its insertion point, so the undo toast's Restore has nothing to paste
 * back into.
 *
 * Nothing in QuickMind was stealing focus, and that took a while to accept:
 * uiohook is a LISTENER (it cannot swallow a key), the strip is a
 * non-focusable NSPanel (it cannot become key), and main's cancel handler
 * touches no window. The app underneath was receiving the same Escape and
 * doing what Escape means to it — blur the field.
 *
 * globalShortcut CAN swallow a key; this file already leans on that for the
 * hotkeys. So Escape is claimed for exactly the life of a recording, which is
 * exactly the window where it means "cancel this dictation" and nothing else.
 *
 * Source assertions: this needs a live Electron main process and a real
 * keyboard.
 */

describe('Escape is claimed only while the mic is live', () => {
  it('arms and disarms through globalShortcut, which is the API that suppresses', () => {
    expect(SHORT).toMatch(/function armEscapeGuard\(\)/);
    expect(SHORT).toMatch(/function disarmEscapeGuard\(\)/);
    expect(SHORT).toMatch(/globalShortcut\.register\('Escape'/);
    expect(SHORT).toMatch(/globalShortcut\.unregister\('Escape'\)/);
    expect(SHORT).toMatch(/armEscapeGuard,\n\s*disarmEscapeGuard,/);
  });

  it('arms at the renderer\'s ONE recording entry', () => {
    // Main has six senders of pill-start-recording and no single terminus;
    // the renderer has exactly one of each. Arming in main would be six copies.
    expect((PILL.match(/send\('pill-start-recording'/g) || []).length
      + (PILL.match(/send\("pill-start-recording"/g) || []).length).toBeGreaterThan(1);
    const at = FLOAT.indexOf('onStartRecording((config = {})');
    const entry = FLOAT.slice(at, FLOAT.indexOf('startRec();', at) + 'startRec();'.length);
    expect(entry).toMatch(/armEscapeGuard\(\);/);
    expect(entry.indexOf('armEscapeGuard()')).toBeLessThan(entry.indexOf('startRec()'));
  });

  it('releases the instant the mic stops, not when the pill goes idle', () => {
    // Command mode NEVER returns to idle — it hands the transcript off and goes
    // straight to the busy pill. Releasing only in returnToIdle would hold
    // Escape hostage for the whole AI response, with nothing left to cancel.
    const stop = FLOAT.slice(FLOAT.indexOf('rec.onstop = async () => {'), FLOAT.indexOf('rec.onstop = async () => {') + 900);
    expect(stop).toMatch(/disarmEscapeGuard\(\);/);
    expect(stop.indexOf('disarmEscapeGuard()'), 'before any await')
      .toBeLessThan(stop.indexOf('await _lastChunkPromise'));
  });

  it('also releases on the paths that never reach rec.onstop', () => {
    // getUserMedia denied, an empty recording, a cancel before the recorder existed.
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
    // The cost of a stuck registration is Escape doing nothing in ANY app, so
    // it must not wait to be noticed.
    const m = SHORT.match(/const ESC_GUARD_MAX_MS = ([^;]+);/);
    expect(m, 'named, not a magic number').toBeTruthy();
    expect(SHORT).toMatch(/_escGuardSafety = setTimeout\(\(\) => \{[\s\S]*?disarmEscapeGuard\(\);/);
  });

  it('survives a settings save wiping every registration', () => {
    // registerShortcut() calls globalShortcut.unregisterAll(), which drops our
    // claim while leaving the bookkeeping saying we hold it — arm() would then
    // early-return and the suppression would be silently dead.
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
    // If the registration is refused, that listener is the only thing left that
    // cancels — deleting it would trade a blurred field for a dead Escape.
    expect(SHORT).toMatch(/if \(e\.keycode === UiohookKey\.Escape\) \{\s*\n\s*cancelViaEscape\('uiohook'\);/);
  });

  it('de-duplicates the two paths, which can both see one press', () => {
    // uiohook's event tap still sees keys globalShortcut consumed, so a single
    // Escape can arrive twice — and a double cancel is a real, visible bug.
    const fn = SHORT.slice(SHORT.indexOf('function cancelViaEscape('), SHORT.indexOf('function cancelViaEscape(') + 400);
    expect(fn).toMatch(/if \(now - _lastEscCancel < 250\) return;/);
    expect(fn).toMatch(/_lastEscCancel = now;/);
  });

  it('kept the stream teardown the old handler did', () => {
    // Escape must still stop a command's answer mid-flight, not just the mic.
    const fn = SHORT.slice(SHORT.indexOf('function cancelViaEscape('), SHORT.indexOf('function armEscapeGuard()'));
    expect(fn).toMatch(/send\('pill-cancel-via-escape'\)/);
    expect(fn).toMatch(/state\.activeAiStreamAborted = true;/);
    expect(fn).toMatch(/state\.aiStreamAbortedTurn = state\.pillTurnSeq;/);
    expect(fn).toMatch(/activeAiStreamReq\).*destroy|destroy\(\)/s);
  });
});
