import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MC = readFileSync(path.join(D, 'lib/macCapture.js'), 'utf8');

describe('a tab whose text could not be read', () => {
  const fn = MC.slice(MC.indexOf('async function _extractBrowserTextMac'), MC.indexOf('* Extract page text from one or more macOS browser tabs'));

  it('says so, instead of arriving as a bare title', () => {
    expect(MC).toMatch(/const NO_PAGE_TEXT_NOTE =/);
    expect(fn).toMatch(/text = `\$\{header\}\\n\$\{NO_PAGE_TEXT_NOTE\}`/);
  });

  it('states it is not known to be empty, in as many words', () => {
    const note = MC.slice(MC.indexOf('const NO_PAGE_TEXT_NOTE ='), MC.indexOf("content.)';") + 12);
    expect(note).toMatch(/NOT known to be empty/);
    expect(note).not.toMatch(/\byou (?:must|should)\b|\bdo not say\b|\balways\b/i);
  });

  it('still keeps the 150-char bar for the SCREENSHOT decision', () => {
    expect(fn).toMatch(/const hasBody = trimmed\.length > 150/);
    expect(MC).toMatch(/if \(!hasBody && visible !== false\) failedSpecs\.push\(spec\)/);
  });

  it('no longer throws away a short page\'s entire content', () => {
    expect(fn).toMatch(/if \(trimmed\) \{/);
    expect(fn).not.toMatch(/if \(hasBody\)\s+text = header/);
  });
});
