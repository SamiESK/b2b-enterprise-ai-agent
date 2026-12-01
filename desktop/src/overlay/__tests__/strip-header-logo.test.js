import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const HTML = readFileSync(path.join(D, 'mini-strip.html'), 'utf8');
const CSS = readFileSync(path.join(D, 'css/strip/03-header.css'), 'utf8');

/**
 * THE HEADER LOGO IS GONE; ITS BOX IS NOT.
 *
 * `.strip-logo` looked like a wrapper around an image. In the override layer it
 * is `flex: 1; min-width: 0` — the elastic middle of the header. It absorbs the
 * leftover width and shrinks as the recording pill expands, which is the only
 * reason the right-hand cluster stays inside the window instead of pushing the
 * + button out of bounds. Removing the element along with the image would have
 * taken that with it, and the damage would only show while recording.
 *
 * --strip-logo-size survives for the same kind of reason: it is what
 * --strip-header-h is computed from, and the settings/history panels offset
 * their content by that so they begin below the divider.
 */
describe('the strip header after the logo', () => {
  it('no longer renders the mark', () => {
    expect(HTML).not.toMatch(/class="strip-logo-icon"/);
    expect(CSS).not.toMatch(/\.strip-logo-icon/);
  });

  it('keeps the element as the header\'s elastic middle', () => {
    // The part that still matters: the spacer must absorb leftover width and
    // shrink as the recording pill expands, or the right cluster overflows.
    expect(CSS).toMatch(/\.strip-logo \{ flex: 1; min-width: 0;/);
  });

  it('is empty and aria-hidden again — the saved chip moved on to the editor corner', () => {
    // The chip passed through this spacer briefly; it lives at the editor's
    // bottom-right now (12-notes.css), so the spacer is back to being pure
    // layout and hidden from assistive tech.
    expect(HTML).toMatch(/<div class="strip-logo" aria-hidden="true"><\/div>/);
    const box = HTML.slice(HTML.indexOf('class="strip-logo"'), HTML.indexOf('strip-header-right'));
    expect(box).not.toMatch(/noteSavedChip/);
  });

  it('still derives the header height, which the panels offset from', () => {
    expect(CSS).toMatch(/--strip-logo-size:\s*40px/);
    expect(CSS).toMatch(/--strip-header-h:\s*calc\(var\(--strip-logo-size\)/);
  });
});
