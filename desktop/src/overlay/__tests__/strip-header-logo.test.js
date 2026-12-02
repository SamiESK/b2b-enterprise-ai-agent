import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const HTML = readFileSync(path.join(D, 'mini-strip.html'), 'utf8');
const CSS = readFileSync(path.join(D, 'css/strip/03-header.css'), 'utf8');

describe('the strip header after the logo', () => {
  it('no longer renders the mark', () => {
    expect(HTML).not.toMatch(/class="strip-logo-icon"/);
    expect(CSS).not.toMatch(/\.strip-logo-icon/);
  });

  it('keeps the element as the header\'s elastic middle', () => {
    expect(CSS).toMatch(/\.strip-logo \{ flex: 1; min-width: 0;/);
  });

  it('is empty and aria-hidden again — the saved chip moved on to the editor corner', () => {
    expect(HTML).toMatch(/<div class="strip-logo" aria-hidden="true"><\/div>/);
    const box = HTML.slice(HTML.indexOf('class="strip-logo"'), HTML.indexOf('strip-header-right'));
    expect(box).not.toMatch(/noteSavedChip/);
  });

  it('still derives the header height, which the panels offset from', () => {
    expect(CSS).toMatch(/--strip-logo-size:\s*40px/);
    expect(CSS).toMatch(/--strip-header-h:\s*calc\(var\(--strip-logo-size\)/);
  });
});
