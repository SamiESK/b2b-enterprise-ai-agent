import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * QuickDot's built-ins: Polish, Shorten, Explain (Explain is a READ action, so
 * text that cannot be edited still has something to offer). Prompt Engineer and
 * Improve retire only where the user never touched them.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

describe('QuickDot presets: Polish, Shorten, Explain', () => {
  it('the app\'s copy of the defaults is the server\'s, byte for byte', () => {
    expect(read('lib/quickdotDefaults.js')).toBe(readFileSync(path.join(D, '..', 'server', 'quickdotDefaults.js'), 'utf8'));
  });

  it('the picker\'s defaults come from it, with Explain as a read action', () => {
    const MD = read('ipc/magicDot.js');
    expect(MD).toMatch(/const DEFAULT_QUICKDOT_PROMPTS = require\('\.\.\/lib\/quickdotDefaults'\)\.DEFAULT_PROMPTS\.map/);
    expect(MD).toMatch(/kind: \(p\.settings && p\.settings\.kind\) \|\| 'replace'/);
    expect(MD).not.toMatch(/id: 'prompt-engineer',\s+name:/);
  });

  it('the cached list gets the same untouched-only swap at startup, keeping shortcut and position', () => {
    const MD = read('ipc/magicDot.js');
    expect(MD).toMatch(/_retireCachedPresets\(store\);/);
    const fn = MD.slice(MD.indexOf('function _retireCachedPresets('), MD.indexOf('let _selectionTimer'));
    expect(fn).toMatch(/planRetirement\(list\)/);
    expect(fn).toMatch(/return \{ \.\.\.d, shortcut: p\.shortcut, position: p\.position \};/);
  });

  it('Shorten and Explain have the full details panel: description, example and rule toggles', () => {
    const Q = read('src/overlay/quickdot.js');
    for (const id of ['shorten', 'explain']) {
      const block = Q.slice(Q.indexOf(`  ${id}: {`), Q.indexOf('\n  },', Q.indexOf(`  ${id}: {`)));
      expect(block, id).toMatch(/desc: '/);
      expect(block, id).toMatch(/rules: \[/);
      expect(block, id).toMatch(/example: `/);
    }
    // Explain's example shows the source and the answer; nothing is struck through.
    const ex = Q.slice(Q.indexOf('  explain: {'), Q.indexOf("  'prompt-engineer': {"));
    expect(ex).toMatch(/class="ex-source"/);
    expect(ex).toMatch(/class="ex-answer"/);
    expect(ex).not.toMatch(/ex-original/);
    expect(ex).toMatch(/exampleLabel: 'EXAMPLE EXPLANATION'/);
    expect(read('css/overlay/22-quickdot.css')).toMatch(/\.qd-preset-example \.ex-source \{/);
  });

  it('a rebuilt Explain prompt never asks for "rewritten text"', () => {
    const Q = read('src/overlay/quickdot.js');
    expect(Q).toMatch(/promptText \+= config\.readOnly \? ' No preamble\.' : ' Output only the rewritten text, no preamble\.';/);
    expect(Q).toMatch(/shorten: 'Shorten this text so it says the same thing in fewer words\./);
  });

  it('the help pages name the new presets', () => {
    expect(read('src/overlay/help-content.js')).toMatch(/Polish, Shorten and Explain come set up on ⌥1, ⌥2 and ⌥3/);
    const R = read('src/overlay/help-resources.js');
    expect(R).toMatch(/<b>Shorten<\/b>/);
    expect(R).toMatch(/<b>Explain<\/b>/);
    expect(R).not.toMatch(/Prompt Engineer|<b>Improve<\/b>/);
  });
});
