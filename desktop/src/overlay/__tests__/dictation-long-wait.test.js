import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// A long dictation, 2026-11-09: "give the cleanup more room, and paste the
// uncleaned transcript when it still runs out". More room makes a long
// cleanup take longer, and the desktop waited 30 s whatever the length, then
// said "Transcription failed" and dropped every word. Now it waits in
// proportion, tells the server how long, and a cleanup that still fails is
// pasted as heard (tidied locally), never dropped.
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const W = require('../../../lib/dictationWait');
const FLOAT = read('floating-btn.js');
const PILL = read('ipc/pill.js');
const API = read('../server/apiClient.js');

describe('the wait grows with the words', () => {
  it('30 s for an ordinary dictation, longer for a long one, never past 3 minutes', () => {
    const w = (n) => W.cleanupWaitMs(Array.from({ length: n }, () => 'word').join(' '));
    expect(w(0)).toBe(30_000);
    expect(w(50)).toBe(30_000);
    expect(w(600)).toBe(30_000);
    expect(w(1000)).toBe(40_000);
    expect(w(4000)).toBe(115_000);
    expect(w(20_000)).toBe(180_000);
  });
});

describe('main waits that long and says so to the server', () => {
  const handler = PILL.slice(PILL.indexOf('ipcMain.handle("transcribe-audio"'), PILL.indexOf('ipcMain.handle("process-command"'));

  it('a streamed dictation being cleaned names its wait; the batch path keeps the fixed one', () => {
    expect(handler).toContain("const _cleanupWait = (rawText && clean) ? require('../lib/dictationWait').cleanupWaitMs(rawText) : 0;");
    expect(handler).toContain('if (_cleanupWait) _transcribeOpts.cleanupWaitMs = _cleanupWait;');
    expect(handler).toContain('Math.max(TRANSCRIBE_TIMEOUT_MS, _cleanupWait + 10_000)');
    expect(handler).toContain('.finally(() => clearTimeout(_timeoutTimer));');
  });

  it('the request carries the wait to the server and waits past it', () => {
    const fn = API.slice(API.indexOf('async function transcribeAudioViaAPI'), API.indexOf('\n}\n', API.indexOf('async function transcribeAudioViaAPI')));
    expect(fn).toContain('if (Number.isFinite(waitMs) && waitMs > 0) body.cleanupWaitMs = waitMs;');
    expect(fn).toContain('{ timeoutMs: waitMs + 5000 }');
  });
});

describe('a cleanup that does not come back pastes the words anyway', () => {
  // The real _cleanRawDictation from floating-btn.js, its IPC stood in for.
  const src = FLOAT.slice(FLOAT.indexOf('async function _cleanRawDictation'), FLOAT.indexOf('\n}\n', FLOAT.indexOf('async function _cleanRawDictation')) + 2);
  const make = (floatAPI) => new Function('window', 'console', `${src}; return _cleanRawDictation;`)({ floatAPI }, { warn() {}, log() {} });
  const RAW = 'so the plan for next quarter has three parts and the first one is hiring';

  it('the server\'s cleanup when it answers', async () => {
    const calls = [];
    const clean = make({
      localCleanup: async (o) => { calls.push(o); return o.force ? { fast: true, text: 'LOCAL' } : { fast: false }; },
      transcribeAudio: async () => ({ transcript: 'Server cleaned it.' }),
    });
    expect(await clean({ rawText: RAW })).toEqual({ transcript: 'Server cleaned it.', snippet: '' });
    expect(calls.some((c) => c.force)).toBe(false);
  });

  it('timed out or failed: tidied here (local-cleanup with force), not "Transcription failed"', async () => {
    const forced = [];
    const clean = make({
      localCleanup: async (o) => { if (o.force) { forced.push(o); return { fast: true, text: 'So the plan for next quarter has three parts.' }; } return { fast: false }; },
      transcribeAudio: async () => { throw new Error('Transcription timed out. Check your connection and API key.'); },
    });
    expect(await clean({ rawText: RAW, confidence: 0.9, appName: 'Notes' })).toEqual({ transcript: 'So the plan for next quarter has three parts.', snippet: '' });
    expect(forced).toEqual([{ rawText: RAW, confidence: 0.9, appContext: 'Notes', isDict: true, force: true }]);
  });

  it('an empty answer counts as none; if the local tidy fails too, the words go as heard', async () => {
    const clean = make({
      localCleanup: async (o) => { if (o.force) throw new Error('main is busy'); return { fast: false }; },
      transcribeAudio: async () => ({ transcript: '   ' }),
    });
    expect(await clean({ rawText: `  ${RAW}  ` })).toEqual({ transcript: RAW, snippet: '' });
  });

  it('a snippet expansion from the server still wins', async () => {
    const clean = make({
      localCleanup: async () => ({ fast: false }),
      transcribeAudio: async () => ({ transcript: '', snippetExpansion: 'My address is 1 Main St' }),
    });
    expect(await clean({ rawText: 'my address' })).toEqual({ transcript: '', snippet: 'My address is 1 Main St' });
  });
});

describe('local-cleanup\'s force tidies every dictation, whatever the server would have done', () => {
  const h = PILL.slice(PILL.indexOf('ipcMain.handle("local-cleanup"'), PILL.indexOf('ipcMain.handle("transcribe-audio"'));
  it('skips the "needs the server" gates and logs the path apart', () => {
    expect(h).toContain('async (_event, { rawText, confidence, appContext, isDict, force })');
    expect(h).toContain("if (style.cleanup === 'high' && !force) return { fast: false };");
    expect(h).toContain('if (!force && (needsStructuralFormatting || needsEmailFormatting || needsSelfCorrection || isSubstantial)) {');
    expect(h).toContain("path: force ? 'local_fallback' : 'fast_local',");
  });
});
