import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const PILL    = read('ipc/pill.js');
const FLOAT   = read('floating-btn.js');
const PRELOAD = read('preload-strip.js');
const DG      = read('lib/deepgramStream.js');

/**
 * ESCAPE WAS THE ONE IRREVERSIBLE KEY IN DICTATION.
 *
 * You speak a paragraph, your hand brushes Escape, and it is gone — no trace,
 * no way back, retype it from memory. It never had to be that way: Deepgram
 * finalises segments as you talk and `deepgramStream` keeps them, so at the
 * instant of the cancel the words already EXIST in main. `deepgram:abort` was
 * not stopping work in progress; it was deleting a finished transcript.
 *
 * The cancel now closes the socket properly and parks the text behind an undo
 * toast for a few seconds. Restore runs the rest of the pipeline; letting the
 * toast expire drops it.
 *
 * Source assertions: this needs a live Electron main process, a real Deepgram
 * socket and a real strip window.
 */

describe('the words survive the cancel', () => {
  it('rests on Deepgram actually retaining them — pin the premise', () => {
    // If this stops being true the whole feature is built on nothing.
    expect(DG).toMatch(/this\._finalSegments\.push/);
    const build = DG.slice(DG.indexOf('_buildResult() {'), DG.indexOf('_buildResult() {') + 300);
    expect(build).toMatch(/this\._finalSegments\.join/);
  });

  it('closes the socket cleanly instead of abandoning it', () => {
    // abort() drops the connection; finish() sends CloseStream and waits, which
    // is what turns "some segments" into the whole transcript.
    const hold = PILL.slice(PILL.indexOf('ipcMain.on("deepgram:hold"'), PILL.indexOf('ipcMain.on("deepgram:hold"') + 1400);
    expect(hold).toMatch(/await streamer\.finish\(\)/);
    expect(hold).not.toMatch(/streamer\.abort\(\)/);
  });

  it('still keeps the next connection warm and still counts the abandon', () => {
    // The two things deepgram:abort did for the app rather than for the user.
    const hold = PILL.slice(PILL.indexOf('ipcMain.on("deepgram:hold"'), PILL.indexOf('ipcMain.on("deepgram:hold"') + 1400);
    expect(hold).toMatch(/deepgramPool\.onRecordingDone\(\)/);
    expect(hold).toMatch(/track\('dictation_cancelled'\)/);
  });

  it('offers nothing when nothing was said', () => {
    const hold = PILL.slice(PILL.indexOf('ipcMain.on("deepgram:hold"'), PILL.indexOf('ipcMain.on("deepgram:hold"') + 1400);
    expect(hold).toMatch(/if \(!text\) \{[\s\S]*?return; \}/);
  });
});

describe('only a cancel with something to recover takes the slow path', () => {
  it('decides once, in one cancel function', () => {
    // The × button, the in-window Escape and the global Escape each had their
    // own copy of the cancel; a fourth caller forgetting the recovery flag is
    // how this regresses.
    expect(FLOAT).toMatch(/function cancelRecording\(\) \{/);
    // All THREE user-facing cancels route through it: the × button, the
    // in-window Escape, and the global Escape (uiohook — the pill is not
    // focusable, so it cannot catch the key itself).
    expect((FLOAT.match(/cancelRecording\(\);/g) || []).length).toBe(3);
    expect(FLOAT).toMatch(/onEscapeCancel\(\(\) => \{\s*if \(cur !== S\.IDLE\) cancelRecording\(\);/);
    expect(FLOAT).toMatch(/if \(e\.key === 'Escape' && cur !== S\.IDLE\) cancelRecording\(\);/);
    // The remaining raw copies: two push-to-talk races that fire on !spoken,
    // and one tap of a voice key (lib/voiceGesture.js), which is thrown away by
    // design. Nothing in any of them is handed back, so they stay plain.
    const raw = [...FLOAT.matchAll(/cancelled = true; chunks = \[\];/g)].map(m => m.index);
    expect(raw.length).toBe(4);
    for (const i of raw.slice(1)) {
      expect(FLOAT.slice(Math.max(0, i - 220), i), 'a raw cancel outside the ptt races and the lone tap')
        .toMatch(/pttStopPending|!spoken|onTapAlone/);
    }
  });

  it('excludes command mode and the batch path, which have nothing to give back', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function cancelRecording() {'), FLOAT.indexOf('function cancelRecording() {') + 700);
    expect(fn, 'a live recording').toMatch(/cur === S\.LISTENING/);
    expect(fn, 'streaming only — batch has audio, not text').toMatch(/&& _useStreaming/);
    expect(fn, 'someone actually spoke').toMatch(/&& spoken/);
    expect(fn, "command mode's cancel is aimed at the answer").toMatch(/!\(window\._pillMode === 'command' \|\| window\._pillMode === 'follow-up'\)/);
  });

  it('falls back to the plain abort for every other cancel', () => {
    const stop = FLOAT.slice(FLOAT.indexOf('if (cancelled) {'), FLOAT.indexOf('if (cancelled) {') + 1200);
    expect(stop).toMatch(/if \(_hold\) window\.floatAPI\.holdStream\(/);
    expect(stop).toMatch(/else window\.floatAPI\.abortStream\(\);/);
    // Consumed, so a later cancel cannot inherit a stale decision.
    expect(stop).toMatch(/_recoverOnCancel = false;/);
  });
});

describe('the toast', () => {
  it('is actionable with a restore and a discard', () => {
    const hold = PILL.slice(PILL.indexOf('ipcMain.on("deepgram:hold"'));
    const call = hold.slice(hold.indexOf('notify({'), hold.indexOf('notify({') + 700);
    expect(call).toMatch(/tier: 'actionable'/);
    expect(call).toMatch(/id: 'restore'/);
    expect(call).toMatch(/id: 'discard'/);
    // An actionable with no buttons is downgraded by normalize() and would wait
    // forever — the visible deadline is what makes this one safe.
    expect(call).toMatch(/expiresIn: CANCEL_UNDO_MS/);
  });

  it('shows what you said, and only on screen', () => {
    const hold = PILL.slice(PILL.indexOf('ipcMain.on("deepgram:hold"'));
    expect(hold).toMatch(/const preview = text\.length > 56/);
    // Packaged builds tee stdout into quickmind.log. The user's speech must not
    // land in a file they never asked for — the length may, the words may not.
    const logs = hold.slice(0, hold.indexOf('notify({')).match(/console\.log\([^)]*\)/g) || [];
    for (const l of logs) expect(l, `logs speech: ${l}`).not.toMatch(/\$\{text\}|\$\{preview\}/);
  });

  it('drops the text when it expires, and on either button', () => {
    expect(PILL).toMatch(/function _dropCancelledDictation\(\)/);
    const drop = PILL.slice(PILL.indexOf('function _dropCancelledDictation()'), PILL.indexOf('function _dropCancelledDictation()') + 260);
    expect(drop).toMatch(/clearTimeout\(_cancelledDictationTimer\)/);
    expect(drop).toMatch(/_cancelledDictation = null;/);
    // The handler takes the parked copy and clears the slot BEFORE branching,
    // so Discard cannot leave it behind and Restore cannot fire twice.
    const cb = PILL.slice(PILL.indexOf('}, (action) => {'), PILL.indexOf('}, (action) => {') + 500);
    expect(cb.indexOf('_dropCancelledDictation();')).toBeLessThan(cb.indexOf("if (action !== 'restore'"));
  });

  it('replaces an older parked transcript rather than stacking', () => {
    const hold = PILL.slice(PILL.indexOf('ipcMain.on("deepgram:hold"'));
    expect(hold.indexOf('_dropCancelledDictation();')).toBeLessThan(hold.indexOf('_cancelledDictation = {'));
  });

  it('uses icons that exist', () => {
    // An unknown name renders nothing and the failure is silent.
    const icons = read('lib/pillNotify.js');
    const set = icons.slice(icons.indexOf('const ICONS = {'), icons.indexOf('const ICON_FOR_TIER'));
    const used = [...PILL.matchAll(/icon: '(\w+)',\n\s*key: 'dictation-undo/g)].map(m => m[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const name of used) expect(set, `icon "${name}" is not defined`).toMatch(new RegExp(`\\n\\s*${name}:`));
  });
});

describe('restore runs the real pipeline, not a second copy of it', () => {
  it('cleans through the one extracted helper', () => {
    expect(FLOAT).toMatch(/async function _cleanRawDictation\(/);
    // Both the normal end-of-recording path and the restore go through it.
    // Two CALL sites (end-of-recording, restore) plus the one definition.
    expect((FLOAT.match(/await _cleanRawDictation\(\{/g) || []).length).toBe(2);
  });

  it('buys the LLM polish only if the user asks for the text back', () => {
    // Cleaning at cancel time would bill every accidental Escape.
    const hold = PILL.slice(PILL.indexOf('ipcMain.on("deepgram:hold"'), PILL.indexOf('ipcMain.on("deepgram:hold"') + 2600);
    expect(hold).not.toMatch(/local-cleanup|transcribeAudio|localCleanup/);
  });

  it('hands the raw text back to the renderer, which owns the pipeline', () => {
    const hold = PILL.slice(PILL.indexOf('ipcMain.on("deepgram:hold"'));
    expect(hold).toMatch(/send\('dictation-restore', \{/);
    expect(PRELOAD).toMatch(/onDictationRestore: \(cb\) => ipcRenderer\.on\("dictation-restore"/);
    expect(PRELOAD).toMatch(/holdStream:\s+\(opts\)\s+=> ipcRenderer\.send\("deepgram:hold"/);
  });

  it('refuses to hijack a pill that has already moved on', () => {
    const h = FLOAT.slice(FLOAT.indexOf('onDictationRestore(async'), FLOAT.indexOf('onDictationRestore(async') + 400);
    expect(h).toMatch(/if \(cur !== S\.IDLE\) return;/);
  });
});

describe('a restore checks where it is landing', () => {
  it('re-reads focus at PASTE time, not at button time', () => {
    // Seconds pass between the cancel, the toast and the click. The last
    // possible moment is the only honest one.
    expect(FLOAT).toMatch(/\{ restored: true, restoreApp: appName \|\| '' \}/);
    expect(PRELOAD).toMatch(/sendTranscript:\s+\(text, recStartTime, opts\)/);
    const h = PILL.slice(PILL.indexOf('if (restored) {'), PILL.indexOf('if (restored) {') + 900);
    expect(h).toMatch(/const nowApp = _getFocusedAppName\(\)/);
  });

  it('copies instead of typing into the wrong window, and says so', () => {
    const h = PILL.slice(PILL.indexOf('if (restored) {'), PILL.indexOf('if (restored) {') + 900);
    expect(h).toMatch(/if \(wasApp && nowApp && nowApp !== wasApp\)/);
    expect(h).toMatch(/clipboard\.writeText\(textToPaste\)/);
    expect(h).toMatch(/title: `Copied — you'd left \$\{wasApp\}`/);
    // …and it must not claim a paste that never happened.
    expect(h).toMatch(/_dictStripDone\(false\);/);
    expect(h.indexOf('return;')).toBeGreaterThan(h.indexOf('clipboard.writeText'));
  });

  it('never restores the old clipboard over a restored paste', () => {
    // Escape reaches the app underneath (uiohook cannot suppress it, and the
    // strip is a non-focusable NSPanel so nothing here steals focus) and most
    // apps blur their text field on it. The paste can therefore land in
    // nothing — and putting the previous clipboard back would then destroy the
    // last copy of what the user said, which is the loss this feature exists
    // to prevent.
    expect(PILL).toMatch(
      /pasteTextAndRestoreClipboard\(textToPaste, restored \? textToPaste : savedClipboard, pasteOpts\)/
    );
    // …and say so, or a silent no-op paste looks like the restore failed.
    const after = PILL.slice(PILL.indexOf('pasteTextAndRestoreClipboard(textToPaste, restored'));
    expect(after.slice(0, 700)).toMatch(/if \(restored\) \{[\s\S]*?key: 'dictation-undo-restored'/);
  });

  it('names the right paste key for the platform', () => {
    expect(PILL).toMatch(/process\.platform === 'darwin' \? '⌘V' : 'Ctrl\+V'/);
  });

  it('leaves the normal dictation path untouched', () => {
    // The check is gated on `restored`, so a plain dictation still pastes the
    // instant it finishes — which is the whole feel of the product.
    const h = PILL.slice(PILL.indexOf('if (restored) {'), PILL.indexOf('pasteTextAndRestoreClipboard(textToPaste'));
    expect(h.match(/_getFocusedAppName\(\)/g) || []).toHaveLength(1);
  });
});
