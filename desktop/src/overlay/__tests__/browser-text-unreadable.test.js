import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MC = readFileSync(path.join(D, 'lib/macCapture.js'), 'utf8');

/**
 * "THE DOCUMENT APPEARS TO BE EMPTY" WAS AN HONEST ANSWER TO A DISHONEST INPUT.
 *
 * A browser tab whose text could not be read was sent as its header alone —
 * `[Browser tab — Untitled document - Google Docs · …]` and nothing else. That
 * is byte-identical to what a genuinely blank tab produces, so the only reading
 * available was "a title, no content", and the model said so. It was not
 * hallucinating; it was describing what it got.
 *
 * Google Docs is the case that keeps producing this: it paints text into a
 * <canvas>, so innerText returns nothing and the AX tree is opaque as well
 * unless the user has enabled Docs' own screen-reader support. No amount of
 * permission-granting changes that, which is why the reported bug persisted with
 * "Allow JavaScript from Apple Events" already on.
 */
describe('a tab whose text could not be read', () => {
  const fn = MC.slice(MC.indexOf('async function _extractBrowserTextMac'), MC.indexOf('* Extract page text from one or more macOS browser tabs'));

  it('says so, instead of arriving as a bare title', () => {
    expect(MC).toMatch(/const NO_PAGE_TEXT_NOTE =/);
    expect(fn).toMatch(/text = `\$\{header\}\\n\$\{NO_PAGE_TEXT_NOTE\}`/);
  });

  it('states it is not known to be empty, in as many words', () => {
    const note = MC.slice(MC.indexOf('const NO_PAGE_TEXT_NOTE ='), MC.indexOf("content.)';") + 12);
    expect(note).toMatch(/NOT known to be empty/);
    // Descriptive, not imperative — it rides in quarantined capture text where
    // instructions are correctly ignored, so it must not rely on being obeyed.
    expect(note).not.toMatch(/\byou (?:must|should)\b|\bdo not say\b|\balways\b/i);
  });

  it('still keeps the 150-char bar for the SCREENSHOT decision', () => {
    // hasBody drives `if (!hasBody) failedSpecs.push(spec)` in the caller — a
    // thin page must still get a screenshot even though its text is now sent.
    expect(fn).toMatch(/const hasBody = trimmed\.length > 150/);
    // …and only for a tab that is ON SCREEN — a screenshot of a background
    // tab would show a different page (browser-tabs-first-launch.test.js).
    expect(MC).toMatch(/if \(!hasBody && visible !== false\) failedSpecs\.push\(spec\)/);
  });

  it('no longer throws away a short page\'s entire content', () => {
    // The old branch required >150 chars to include the body AT ALL, so a login
    // screen or a one-line note arrived as a bare title too — a second way to
    // manufacture the same false "empty".
    expect(fn).toMatch(/if \(trimmed\) \{/);
    expect(fn).not.toMatch(/if \(hasBody\)\s+text = header/);
  });
});
