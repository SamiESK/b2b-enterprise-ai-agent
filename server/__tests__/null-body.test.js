import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// "Couldn't disconnect Claude — Unexpected token 'n', "null" is not valid JSON."
// apiClient turned a `null` body argument into the text "null", and the
// server's strict JSON parser answers that with a 400. Disconnect and the
// local connector's reads both passed null.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(path.resolve(HERE, '..', ...p), 'utf8');

describe('a null body is no body', () => {
  it('the client sends nothing for null, and no call passes null any more', () => {
    const api = read('apiClient.js');
    expect(api).toMatch(/if \(body !== undefined && body !== null\) \{/);
    expect(api).not.toMatch(/request\('(?:GET|POST|PUT|DELETE)', [^;]*?, null, \{/);
  });

  it('the server accepts `null` from builds already installed, and only that', () => {
    const idx = read('index.js');
    const parser = idx.indexOf('app.use(express.json(');
    const tolerate = idx.indexOf("err.type === 'entity.parse.failed' && String(err.body || '').trim() === 'null'");
    expect(parser).toBeGreaterThan(0);
    expect(tolerate).toBeGreaterThan(parser);
    expect(idx.slice(tolerate, tolerate + 200)).toMatch(/req\.body = \{\};\s*return next\(\);/);
  });
});
