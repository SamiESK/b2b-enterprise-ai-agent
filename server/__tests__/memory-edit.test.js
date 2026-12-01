import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Editing a memory by hand (ADR 0028). The rules are pure (memoryEdit.js) and
// tested directly; memory.js and the route need a database, so their wiring is
// pinned by its shape, as the other memory tests do.

const { cleanMemoryText, isMemoryId, cosineDistance, isCorrection, MAX_MEMORY_TEXT } = await import('../memoryEdit.js');

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(SERVER, rel), 'utf8');

describe('what a memory may be changed to', () => {
  it('one trimmed paragraph', () => {
    expect(cleanMemoryText('  Lives in   Lyon\n now ')).toEqual({ ok: true, text: 'Lives in Lyon now' });
  });
  it('never empty, never anything but text, never too long', () => {
    expect(cleanMemoryText('   \n ').ok).toBe(false);
    expect(cleanMemoryText(null).ok).toBe(false);
    expect(cleanMemoryText({ content: 'x' }).ok).toBe(false);
    expect(cleanMemoryText('a'.repeat(MAX_MEMORY_TEXT)).ok).toBe(true);
    expect(cleanMemoryText('a'.repeat(MAX_MEMORY_TEXT + 1)).ok).toBe(false);
  });
  it('a memory id is a UUID; a rule card or a dictionary word is not one', () => {
    expect(isMemoryId('3f0b6a8e-6c1d-4b7e-9a51-2f6c0d9e8a17')).toBe(true);
    expect(isMemoryId('rule:12')).toBe(false);
    expect(isMemoryId('dict_7')).toBe(false);
    expect(isMemoryId(undefined)).toBe(false);
  });
});

describe('a correction, or only a rewording', () => {
  it('measures as pgvector does, from numbers or from its text form', () => {
    expect(cosineDistance([1, 0], [1, 0])).toBeCloseTo(0, 6);
    expect(cosineDistance('[1,0]', [0, 1])).toBeCloseTo(1, 6);
    expect(cosineDistance([1, 0], null)).toBeNull();
    expect(cosineDistance([1, 0], [1, 0, 0])).toBeNull();
  });
  it('a rewording (still close in meaning) leaves the old context alone; a correction quiets it', () => {
    expect(isCorrection([1, 0, 0], [0.99, 0.05, 0], 0.2)).toBe(false);
    expect(isCorrection([1, 0, 0], [0.2, 0.9, 0.1], 0.2)).toBe(true);
    expect(isCorrection(null, [1, 0], 0.2)).toBe(true);   // cannot tell: treat it as a correction
  });
});

describe('the wiring', () => {
  const mem = read('memory.js');
  const fn = mem.slice(mem.indexOf('async function updateMemory('), mem.indexOf('async function forgetConversation('));

  it('only this user\'s memory is read and written', () => {
    expect(fn).toMatch(/FROM user_memory WHERE id = \$1 AND user_id = \$2/);
    expect(fn).toMatch(/UPDATE user_memory SET content = \$1, embedding = \$2::vector WHERE id = \$3 AND user_id = \$4/);
    expect(fn).toMatch(/if \(!isMemoryId\(memoryId\)\) return null;/);
  });
  it('fails closed: no embedding, no change', () => {
    expect(fn.indexOf("_editError(503, 'memory_embed_failed'")).toBeGreaterThan(-1);
    expect(fn.indexOf("_editError(503, 'memory_embed_failed'")).toBeLessThan(fn.indexOf('UPDATE user_memory SET content'));
  });
  it('secrets are scrubbed, a correction quiets the old claim (never the row itself), the cache is flushed', () => {
    expect(fn).toMatch(/const text = scrubSecrets\(clean\.text\)\.text;/);
    expect(fn).toMatch(/isCorrection\(old\.embedding, embedding, MEM\.staleSuppressMaxDistance\)/);
    expect(fn).toMatch(/_suppressStaleContext\(userId, \[\{ embedding: old\.embedding, created_at: new Date\(\), keepId: memoryId \}\]\)/);
    expect(fn).toMatch(/_cacheInvalidate\(userId\);/);
    const sup = mem.slice(mem.indexOf('async function _suppressStaleContext('), mem.indexOf('async function saveMemories('));
    expect(sup).toMatch(/\$\{f\.keepId \? 'AND id <> \$5' : ''\}`, f\.keepId \? \[\.\.\.args, f\.keepId\] : args\)/);
    expect(mem).toMatch(/^\s+updateMemory,$/m);
  });
  it('PATCH /api/memory/:id: 404 when not theirs, 400 and 503 said plainly', () => {
    const route = read('routes/memory.js');
    const patch = route.slice(route.indexOf("router.patch('/:id'"));
    expect(patch).toMatch(/const saved = await updateMemory\(memId, userId, \(req\.body \|\| \{\}\)\.content\);/);
    expect(patch).toMatch(/if \(!saved\) return res\.status\(404\)/);
    expect(patch).toMatch(/if \(e\.status === 400 \|\| e\.status === 503\) return res\.status\(e\.status\)\.json\(\{ error: e\.message, code: e\.code \}\);/);
  });
});
