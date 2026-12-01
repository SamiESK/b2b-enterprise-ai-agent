import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const rule = (css, sel) => {
  const i = css.indexOf(sel + '{') >= 0 ? css.indexOf(sel + '{') : css.indexOf(sel + ' {');
  expect(i, `${sel} rule`).toBeGreaterThan(-1);
  return css.slice(i, css.indexOf('}', i) + 1);
};

/**
 * The QuickMind logo above every answer (option A, chosen 2026-10-05): a small
 * mark in a left gutter beside the answer. It used to be a wrapping flex row,
 * so an answer that starts with a card wrapped below the logo and left it
 * alone on a line above the card.
 */
describe('main window: the logo has its own gutter', () => {
  const css = read('css/overlay/06-history.css');

  it('the answer is one column 34px in, the logo pinned at the top of the gutter', () => {
    expect(rule(css, '.chat-msg-ai')).toMatch(/display:block;[\s\S]*position:relative;[\s\S]*padding-left:34px;/);
    expect(rule(css, '.chat-msg-ai > .chat-msg-ai-logo')).toMatch(/position:absolute;left:0;top:3px;/);
  });

  it('no wrapping row, and no faked 34px indent on the time', () => {
    expect(css).not.toMatch(/\.chat-msg-ai\{\s*flex-wrap:wrap;\s*\}/);
    expect(css).not.toMatch(/\.chat-msg-ai \.chat-msg-time\{[^}]*padding-left:34px/);
  });

  it('every answer path still puts the logo first', () => {
    const js = read('src/overlay/ipc-handlers.js');
    expect((js.match(/class="chat-msg-ai-logo"|className = 'chat-msg-ai-logo'/g) || []).length).toBeGreaterThanOrEqual(3);
  });
});

describe('strip: the same gutter', () => {
  const css = read('css/strip/05-result.css');
  it('a mark drawn in a 44px gutter, skipped for artifact cards and while the answer is empty', () => {
    expect(rule(css, '.conv-msg-ai:not(.conv-artifact)')).toMatch(/padding-left:\s*44px;/);
    const mark = rule(css, '.conv-msg-ai:not(.conv-artifact)::before');
    expect(mark).toMatch(/url\('\.\.\/\.\.\/assets\/icons\/1-icon\.png'\)/);
    expect(mark).toMatch(/position:\s*absolute;/);
    expect(css).toMatch(/\.conv-msg-ai:empty::before \{ display: none; \}/);
  });
});
