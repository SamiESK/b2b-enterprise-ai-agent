import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const PILL  = read('ipc/pill.js');
const MAIN  = read('main.js');
const VOICE = read('src/strip/voice.js');
const FLOAT = read('floating-btn.js');

/**
 * THE MIC OPENING IS FREE TIME, AND WE WERE NOT SPENDING IT.
 *
 * The server's dictation-cleanup prompt has a ~3.5k-token cached prefix, and the
 * first request into a cold cache window pays the WRITE — slower and dearer than
 * an uncached call. Someone who dictates once every few minutes therefore paid
 * the write every single time and never read the cache once.
 *
 * The window the user is speaking in is dead time on our side: nobody is waiting
 * on anything. Telling the server the mic just opened moves the write into it.
 *
 * Source assertions: this needs a live Electron main process and a real server.
 */

describe('the server hears about a recording the moment it starts', () => {
  const handler = PILL.slice(PILL.indexOf('ipcMain.handle("deepgram:start"'), PILL.indexOf('ipcMain.on("deepgram:chunk"'));

  it('warms from the one place every dictation goes through', () => {
    // preload-strip `startStream` → this handler is the single entry: the pill,
    // the strip and the batch fallback all arrive here. One hook covers all.
    expect(handler).toMatch(/deps\.warmDictation\?\.\(\)/);
  });

  it('warms BEFORE opening the stream, not after', () => {
    // After the await, the cache write races the user's first words instead of
    // running alongside them — which is the entire point of doing it here.
    expect(handler.indexOf('warmDictation')).toBeLessThan(handler.indexOf('deepgramPool.start('));
  });

  it('never lets the warm block or fail a recording', () => {
    // A hint that can throw or be awaited is a hint that can stop a recording.
    expect(handler).toMatch(/try \{ deps\.warmDictation\?\.\(\); \} catch \{\}/);
    expect(handler).not.toMatch(/await deps\.warmDictation/);
  });

  it('is optional at the seam, so an older main.js cannot crash the handler', () => {
    expect(handler).toContain('warmDictation?.(');
  });
});

describe('main.js actually supplies it', () => {
  it('pulls it off the API client', () => {
    // Without this the optional call above is a silent no-op forever — the exact
    // shape of "the fix that was never wired up".
    expect(MAIN).toMatch(/getDeepgramToken, warmDictation, flushQueue/);
  });

  it('passes it into the pill IPC deps', () => {
    const reg = MAIN.slice(MAIN.indexOf('ipcPill.register({'), MAIN.indexOf('});', MAIN.indexOf('ipcPill.register({')));
    expect(reg).toMatch(/^\s*warmDictation,$/m);
  });
});

/**
 * A PAUSE IS NOT A STOP — IN EITHER COPY OF THE VOICE LOOP.
 *
 * Both shipped voice modes end on an explicit signal: hands-free on a second
 * hotkey press, push-to-talk on the key coming up. Silence means the user is
 * thinking, so auto-stopping on it cuts them off mid-sentence.
 *
 * floating-btn.js already knew that. The strip's copy did not, and excluded only
 * hands-free — so holding the push-to-talk key and pausing to think ended the
 * recording in the strip and did nothing in the pill. Two copies of one rule,
 * and only one of them had been fixed.
 */
describe('the silence auto-stop excludes the same modes in both copies', () => {
  // 'hold' is a voice key held down (lib/voiceGesture.js): its release ends it.
  const GUARD = /voiceMode !== 'hands-free' && voiceMode !== 'hold' && voiceMode !== 'push-to-talk'/;

  it('is the same rule in the strip', () => {
    expect(VOICE).toMatch(GUARD);
  });

  it('is the same rule in the pill', () => {
    expect(FLOAT).toMatch(GUARD);
  });

  it('leaves no copy testing hands-free alone', () => {
    for (const [name, src] of [['strip/voice.js', VOICE], ['floating-btn.js', FLOAT]]) {
      const lone = src.match(/voiceMode !== 'hands-free'(?! && voiceMode !== 'hold' && voiceMode !== 'push-to-talk')/g) || [];
      expect(lone, `${name} still has a hands-free-only silence guard`).toHaveLength(0);
    }
  });
});
