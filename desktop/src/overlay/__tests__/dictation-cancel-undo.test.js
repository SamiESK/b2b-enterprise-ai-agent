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


describe('the words survive the cancel', () => {
  it('rests on Deepgram actually retaining them — pin the premise', () => {
    expect(DG).toMatch(/this\._finalSegments\.push/);
    const build = DG.slice(DG.indexOf('_buildResult() {'), DG.indexOf('_buildResult() {') + 300);
    expect(build).toMatch(/this\._finalSegments\.join/);
  });

  it('closes the socket cleanly instead of abandoning it', () => {
    const hold = PILL.slice(PILL.indexOf('ipcMain.on("deepgram:hold"'), PILL.indexOf('ipcMain.on("deepgram:hold"') + 1400);
    expect(hold).toMatch(/await streamer\.finish\(\)/);
    expect(hold).not.toMatch(/streamer\.abort\(\)/);
  });

  it('still keeps the next connection warm and still counts the abandon', () => {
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
    expect(FLOAT).toMatch(/function cancelRecording\(\) \{/);
    expect((FLOAT.match(/cancelRecording\(\);/g) || []).length).toBe(3);
    expect(FLOAT).toMatch(/onEscapeCancel\(\(\) => \{\s*if \(cur !== S\.IDLE\) cancelRecording\(\);/);
    expect(FLOAT).toMatch(/if \(e\.key === 'Escape' && cur !== S\.IDLE\) cancelRecording\(\);/);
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
    expect(call).toMatch(/expiresIn: CANCEL_UNDO_MS/);
  });

  it('shows what you said, and only on screen', () => {
    const hold = PILL.slice(PILL.indexOf('ipcMain.on("deepgram:hold"'));
    expect(hold).toMatch(/const preview = text\.length > 56/);
    const logs = hold.slice(0, hold.indexOf('notify({')).match(/console\.log\([^)]*\)/g) || [];
    for (const l of logs) expect(l, `logs speech: ${l}`).not.toMatch(/\$\{text\}|\$\{preview\}/);
  });

  it('drops the text when it expires, and on either button', () => {
    expect(PILL).toMatch(/function _dropCancelledDictation\(\)/);
    const drop = PILL.slice(PILL.indexOf('function _dropCancelledDictation()'), PILL.indexOf('function _dropCancelledDictation()') + 260);
    expect(drop).toMatch(/clearTimeout\(_cancelledDictationTimer\)/);
    expect(drop).toMatch(/_cancelledDictation = null;/);
    const cb = PILL.slice(PILL.indexOf('}, (action) => {'), PILL.indexOf('}, (action) => {') + 500);
    expect(cb.indexOf('_dropCancelledDictation();')).toBeLessThan(cb.indexOf("if (action !== 'restore'"));
  });

  it('replaces an older parked transcript rather than stacking', () => {
    const hold = PILL.slice(PILL.indexOf('ipcMain.on("deepgram:hold"'));
    expect(hold.indexOf('_dropCancelledDictation();')).toBeLessThan(hold.indexOf('_cancelledDictation = {'));
  });

  it('uses icons that exist', () => {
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
    expect((FLOAT.match(/await _cleanRawDictation\(\{/g) || []).length).toBe(2);
  });

  it('buys the LLM polish only if the user asks for the text back', () => {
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
    expect(h).toMatch(/_dictStripDone\(false\);/);
    expect(h.indexOf('return;')).toBeGreaterThan(h.indexOf('clipboard.writeText'));
  });

  it('never restores the old clipboard over a restored paste', () => {
    expect(PILL).toMatch(
      /pasteTextAndRestoreClipboard\(textToPaste, restored \? textToPaste : savedClipboard, pasteOpts\)/
    );
    const after = PILL.slice(PILL.indexOf('pasteTextAndRestoreClipboard(textToPaste, restored'));
    expect(after.slice(0, 700)).toMatch(/if \(restored\) \{[\s\S]*?key: 'dictation-undo-restored'/);
  });

  it('names the right paste key for the platform', () => {
    expect(PILL).toMatch(/process\.platform === 'darwin' \? '⌘V' : 'Ctrl\+V'/);
  });

  it('leaves the normal dictation path untouched', () => {
    const h = PILL.slice(PILL.indexOf('if (restored) {'), PILL.indexOf('pasteTextAndRestoreClipboard(textToPaste'));
    expect(h.match(/_getFocusedAppName\(\)/g) || []).toHaveLength(1);
  });
});
