import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');

/**
 * ONE GLOBAL LEXICAL SCOPE, SHARED BY EVERY CLASSIC SCRIPT IN THE DOCUMENT.
 *
 * mini-strip.html loads seven plain `<script src>` files. They are not modules,
 * so their top-level `const` / `let` / `class` declarations all land in the same
 * global lexical environment — and a lexical redeclaration is a SyntaxError that
 * kills the ENTIRE later file before its first statement runs.
 *
 * This is not a style rule. `lib/uiSound.js` and `lib/pillNotify.js` both
 * declared `TIERS`, `API` and `_win`. uiSound loads first, so pillNotify.js
 * never parsed:
 *
 *   [strip:error] Uncaught SyntaxError: Identifier 'TIERS' has already been
 *                 declared (pillNotify.js:1)
 *
 * `window.QMNotify` was therefore never defined, and every pill notification
 * was dropped by a renderer that could not have drawn one. It survived four
 * rounds of field reports because a renderer SyntaxError reached nothing until
 * the console was forwarded to the terminal — main logged the notification
 * being sent, and there was no second line anywhere.
 *
 * The script list is READ FROM THE HTML, not hardcoded, so a script added
 * tomorrow is covered without anyone remembering this file exists.
 */

const html = readFileSync(path.join(DESKTOP, 'mini-strip.html'), 'utf8');

/** Plain `<script src="…">` only — `type="module"` gets its own scope. */
function classicScripts(markup) {
  const out = [];
  const re = /<script\b([^>]*)>/gi;
  let m;
  while ((m = re.exec(markup))) {
    const attrs = m[1];
    if (/\btype\s*=\s*["']module["']/i.test(attrs)) continue;
    const src = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    if (src) out.push(src[1]);
  }
  return out;
}

/**
 * Top-level lexical declarations — column 0 only.
 *
 * Deliberately crude, and that is the right trade: it cannot miss a real
 * top-level declaration (they are all at column 0 in this codebase), and a
 * false positive is a name two files genuinely share, which is worth renaming
 * whether or not the engine would have thrown.
 */
function topLevelLexical(src) {
  const names = [];
  const re = /^(?:const|let|class)\s+([A-Za-z_$][\w$]*)/gm;
  let m;
  while ((m = re.exec(src))) names.push(m[1]);
  return names;
}

const scripts = classicScripts(html);

describe('the strip window’s classic scripts share one global scope', () => {
  it('finds the script tags at all (the scan is worthless if it reads nothing)', () => {
    expect(scripts.length).toBeGreaterThanOrEqual(5);
    expect(scripts).toContain('lib/pillNotify.js');
    expect(scripts).toContain('lib/uiSound.js');
  });

  it('no two of them declare the same top-level name', () => {
    const owners = new Map();          // name → [file, …]
    const missing = [];
    for (const rel of scripts) {
      let src;
      try { src = readFileSync(path.join(DESKTOP, rel), 'utf8'); }
      catch { missing.push(rel); continue; }
      for (const name of topLevelLexical(src)) {
        if (!owners.has(name)) owners.set(name, []);
        const list = owners.get(name);
        if (!list.includes(rel)) list.push(rel);
      }
    }
    expect(missing, 'every script tag points at a file that exists').toEqual([]);

    const clashes = [...owners.entries()]
      .filter(([, files]) => files.length > 1)
      .map(([name, files]) => `${name} — ${files.join(' + ')}`);

    expect(
      clashes,
      'A duplicated top-level const/let/class is a SyntaxError that kills the '
      + 'whole later file before it runs. Rename one of them.'
    ).toEqual([]);
  });

  /**
   * THE AUTHORITATIVE CHECK. The regex above explains WHICH names clash, which
   * is what you need to fix one; this proves whether the engine actually
   * accepts the program the browser is handed. `new vm.Script` parses without
   * executing, so no browser global is touched — a redeclaration throws exactly
   * the SyntaxError Chromium threw, from the same parser.
   */
  it('the concatenation the browser is handed actually parses', () => {
    const joined = scripts
      .map((rel) => readFileSync(path.join(DESKTOP, rel), 'utf8'))
      .join('\n;\n');
    expect(() => new vm.Script(joined, { filename: '<all classic scripts>' })).not.toThrow();
  });

  // The specific three that were live, so the fix cannot be quietly reverted.
  it('uiSound keeps its own names for the three that collided', () => {
    const s = readFileSync(path.join(DESKTOP, 'lib/uiSound.js'), 'utf8');
    expect(s).not.toMatch(/^const TIERS\b/m);
    expect(s).not.toMatch(/^const API\b/m);
    expect(s).not.toMatch(/^const _win\b/m);
    expect(s).toMatch(/^const VOICE\b/m);
    expect(s).toMatch(/^const SOUND\b/m);
    expect(s).toMatch(/^const _host\b/m);
  });

  it('and still publishes the same public surface', () => {
    const s = readFileSync(path.join(DESKTOP, 'lib/uiSound.js'), 'utf8');
    expect(s).toMatch(/_host\.QMSound = SOUND/);
    expect(s).toMatch(/module\.exports = SOUND/);
    // The exported key is unchanged — only the top-level binding was renamed.
    expect(s).toMatch(/TIERS: VOICE/);
  });
});
