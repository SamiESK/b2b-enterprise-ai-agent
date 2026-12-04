import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { doneWithText, answeredNothing, EMPTY_ANSWER_MESSAGE } from '../../shared/empty-answer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

describe('an answer that came back with no text', () => {
  it('is shown as a short message, never an empty bubble, and is never pasted', () => {
    for (const result of ['', '   \n', '\u200b', undefined, null]) {
      expect(answeredNothing(result)).toBe(true);
      expect(doneWithText({ result, paste: true })).toEqual({ result: EMPTY_ANSWER_MESSAGE, paste: false, empty: true });
    }
  });

  it('an answer with text is left alone', () => {
    expect(doneWithText({ result: 'It resets your character.', paste: true })).toEqual({ result: 'It resets your character.', paste: true, empty: false });
  });

  it('a continuation that added nothing keeps the answer it continued', () => {
    expect(doneWithText({ result: '', paste: false, continued: true }).empty).toBe(false);
  });

  it('the strip applies it on done, before the bubble is finished or anything is pasted', () => {
    const page = read('src/strip/ipc-handlers.js');
    expect(page).toContain("import { doneWithText } from '../shared/empty-answer.js';");
    const done = page.slice(page.indexOf('window.stripAPI.onStreamDone('), page.indexOf('function _continueAnswer('));
    const at = done.indexOf('const _shown = doneWithText({ result, paste, continued });');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(done.indexOf('setStreamText(result);'));
    expect(done).toContain('result = _shown.result;');
    expect(done).toContain('paste = _shown.paste;');
  });
});
