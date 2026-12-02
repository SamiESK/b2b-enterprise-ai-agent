import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const css = (p) => readFileSync(path.join(D, 'css', p), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');


function selectable(cssText, selector) {
  const want = selector.replace(/\s+/g, ' ').trim();
  for (const rule of cssText.split('}')) {
    const at = rule.lastIndexOf('{');
    if (at < 0) continue;
    const selectors = rule.slice(0, at).split(',').map((s) => s.replace(/\s+/g, ' ').trim());
    const body = rule.slice(at + 1);
    if (selectors.includes(want) && /user-select\s*:\s*text/.test(body)) return true;
  }
  return false;
}

describe('overlay: what the user reads can be highlighted', () => {
  const tokens = css('overlay/01-tokens.css');
  const history = css('overlay/06-history.css');
  const meetings = css('overlay/18-meetings.css');
  const home = css('overlay/05-home.css');

  it('starts from the unselectable reset', () => {
    expect(tokens).toMatch(/^\*,\*::before,\*::after\{[^}]*user-select:none/);
  });

  it.each([
    ['chat bubbles',        history,  '.chat-msg-bubble *'],
    ['meeting notes',       meetings, '.lm-notes-scroll'],
    ['meeting transcript',  meetings, '.lm-tx-line'],
    ['saved meeting detail', meetings, '.mtg-section'],
    ['daily brief headline', tokens,  '.home-brief-headline'],
    ['daily brief meetings', tokens,  '.home-brief-mtg'],
    ['daily brief actions',  home,    '.home-brief-action-text'],
    ['dictation text',       tokens,  '.dict-item-text'],
    ['help text',            tokens,  '.qm-help p'],
  ])('%s', (_, sheet, selector) => {
    expect(selectable(sheet, selector), `${selector} must opt back in to user-select: text`).toBe(true);
  });
});

describe('strip: what the user reads can be highlighted', () => {
  const tokens = css('strip/01-tokens.css');
  const result = css('strip/05-result.css');
  const settings = css('strip/08-settings.css');

  it.each([
    ['answer bubbles',       result,   '.conv-msg-ai *'],
    ['history viewer',       settings, '.viewer-msg-text *'],
    ['note viewer body',     tokens,   '.note-viewer-content'],
    ['note viewer title',    tokens,   '.note-viewer-title'],
    ['meeting notes view',   tokens,   '.meeting-notes-view'],
  ])('%s', (_, sheet, selector) => {
    expect(selectable(sheet, selector), `${selector} must opt back in to user-select: text`).toBe(true);
  });
});
