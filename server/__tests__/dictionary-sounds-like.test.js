import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// The Dictionary's "sounds like" saved the misspelling as a second word, and
// the rule it should have been lived only on one computer. It is now a column
// on the word, and "add Priya to my dictionary" in a chat writes the same row.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const { extractBlockSpecs } = require_(path.join(ROOT, 'server/actionBlocks.js'));

describe('sounds-like is a rule on the word', () => {
  it('the table has the column, added idempotently', () => {
    expect(read('server/migrations.js')).toMatch(/ALTER TABLE dictionary ADD COLUMN IF NOT EXISTS sounds_like TEXT/);
  });

  it('the route reads it and returns it', () => {
    const r = read('server/routes/dictionary.js');
    expect(r).toMatch(/SELECT id, word, sounds_like, created_at FROM dictionary/);
    expect(r).toMatch(/addDictionaryWord\(userId, \{ word, soundsLike \}\)/);
  });

  it('the store dedupes, caps Free, and sets the rule on an existing word', () => {
    const s = read('server/dictionaryStore.js');
    expect(s).toMatch(/LOWER\(word\) = LOWER\(\$2\)/);
    expect(s).toMatch(/checkResourceLimit\(await getUserPlan\(userId\), 'dictionary'/);
    expect(s).toMatch(/UPDATE dictionary SET sounds_like = \$1 WHERE id = \$2 AND user_id = \$3/);
  });
});

describe('normalizeSoundsLike', () => {
  // Loaded without a database: the module only touches the pool when called.
  it('drops empty values and ones equal to the word', () => {
    const src = read('server/dictionaryStore.js');
    const body = src.slice(src.indexOf('function normalizeSoundsLike'), src.indexOf('/**', src.indexOf('function normalizeSoundsLike')));
    const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 200);
    const normalizeSoundsLike = new Function('clean', `${body}; return normalizeSoundsLike;`)(clean);
    expect(normalizeSoundsLike('Priya', '')).toBe(null);
    expect(normalizeSoundsLike('Priya', '  PRIYA ')).toBe(null);
    expect(normalizeSoundsLike('Priya', '  pria ')).toBe('pria');
    expect(normalizeSoundsLike('Kubernetes', 'cuber  netes')).toBe('cuber netes');
  });
});

describe('"add it to my dictionary" in a chat', () => {
  it('the model is told how, and only on request, in the prompt the route sends', () => {
    // These lines went only into actionEngine.js's CONVERSATION_SYSTEM_PROMPT,
    // which nothing sent, so from 2026-10-03 to 10-28 no model was ever told
    // about [DICT_ADD]. They are in COMBINED_SYSTEM_PROMPT now (ADR 0033).
    const { __prompt } = require_('../actionEngine');
    const p = __prompt.COMBINED_SYSTEM_PROMPT;
    expect(p).toMatch(/\[DICT_ADD\]\{"word":"Priya","soundsLike":"pria"\}\[\/DICT_ADD\]/);
    expect(p).toMatch(/Never add words the user did not ask for/);
  });

  it('the server writes it after the stream and tells the client', () => {
    const ai = read('server/routes/ai.js');
    expect(ai).toMatch(/extractBlockSpecs\(fullResponse, \/\\\[DICT_ADD\\\]\/g\)/);
    expect(ai).toMatch(/type: 'dictionary_added', entry: r\.entry/);
  });

  it('every client hides the block from the visible answer', () => {
    for (const f of ['server/controlMarkers.js', 'desktop/src/shared/control-blocks.js', 'desktop/src/shared/markers.js', 'server/aiAppsFormat.js']) {
      expect(read(f), f).toMatch(/DICT_ADD/);
    }
  });

  it('extracts blocks even without a closing tag, and with braces inside strings', () => {
    const specs = extractBlockSpecs('Done. [DICT_ADD]{"word":"Q}M"}[/DICT_ADD] [DICT_ADD]{"word":"Priya","soundsLike":"pria"}', /\[DICT_ADD\]/g);
    expect(specs.map((s) => JSON.parse(s.json))).toEqual([{ word: 'Q}M' }, { word: 'Priya', soundsLike: 'pria' }]);
  });
});
