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


describe('the server hears about a recording the moment it starts', () => {
  const handler = PILL.slice(PILL.indexOf('ipcMain.handle("deepgram:start"'), PILL.indexOf('ipcMain.on("deepgram:chunk"'));

  it('warms from the one place every dictation goes through', () => {
    expect(handler).toMatch(/deps\.warmDictation\?\.\(\)/);
  });

  it('warms BEFORE opening the stream, not after', () => {
    expect(handler.indexOf('warmDictation')).toBeLessThan(handler.indexOf('deepgramPool.start('));
  });

  it('never lets the warm block or fail a recording', () => {
    expect(handler).toMatch(/try \{ deps\.warmDictation\?\.\(\); \} catch \{\}/);
    expect(handler).not.toMatch(/await deps\.warmDictation/);
  });

  it('is optional at the seam, so an older main.js cannot crash the handler', () => {
    expect(handler).toContain('warmDictation?.(');
  });
});

describe('main.js actually supplies it', () => {
  it('pulls it off the API client', () => {
    expect(MAIN).toMatch(/getDeepgramToken, warmDictation, flushQueue/);
  });

  it('passes it into the pill IPC deps', () => {
    const reg = MAIN.slice(MAIN.indexOf('ipcPill.register({'), MAIN.indexOf('});', MAIN.indexOf('ipcPill.register({')));
    expect(reg).toMatch(/^\s*warmDictation,$/m);
  });
});

describe('the silence auto-stop excludes the same modes in both copies', () => {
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
