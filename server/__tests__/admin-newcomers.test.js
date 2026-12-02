import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = readFileSync(path.resolve(SERVER, 'routes/admin.js'), 'utf8');
const BLOCK_START = SRC.indexOf('const UUID_RE =');
const block = SRC.slice(BLOCK_START, SRC.indexOf('module.exports'));
const code = block.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');

describe('admin newcomers endpoints', () => {
  it('exist behind the same admin-token router', () => {
    expect(BLOCK_START).toBeGreaterThan(-1);
    expect(block).toMatch(/router\.get\('\/newcomers'/);
    expect(block).toMatch(/router\.get\('\/user\/:id\/activity'/);
    expect(SRC.indexOf("req.get('x-admin-token')")).toBeLessThan(SRC.indexOf("router.get('/newcomers'"));
  });

  it('validates the user id before querying', () => {
    expect(block).toMatch(/if \(!UUID_RE\.test\(id\)\) return res\.status\(400\)/);
  });
});

describe('a placeholder admin token keeps the admin API off', () => {
  const run = async (configured, supplied) => {
    const prev = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = configured;
    try {
      const { createRequire } = await import('node:module');
      const router = createRequire(import.meta.url)(path.resolve(SERVER, 'routes/admin.js'));
      const gate = router.stack[0].handle;
      let status = null, nexted = false;
      const res = { status(s) { status = s; return this; }, json() { return this; } };
      gate({ get: () => supplied }, res, () => { nexted = true; });
      return { status, nexted };
    } finally {
      if (prev === undefined) delete process.env.ADMIN_API_TOKEN; else process.env.ADMIN_API_TOKEN = prev;
    }
  };

  it('"unused" answers 404 even when the caller sends "unused"', async () => {
    expect(await run('unused', 'unused')).toEqual({ status: 404, nexted: false });
  });

  it('a real 64-character token still works, and a wrong one is refused', async () => {
    const t = 'a'.repeat(64);
    expect(await run(t, t)).toEqual({ status: null, nexted: true });
    expect(await run(t, 'b'.repeat(64))).toEqual({ status: 403, nexted: false });
  });
});

describe('the admin conversation viewer keeps its safeguards', () => {
  const one = code.slice(code.indexOf("router.get('/user/:id/conversations/:convId'"));
  const viewer = one.slice(0, one.indexOf('\n});') + 4);

  it('lists one user\'s conversations, by validated id, capped', () => {
    expect(code).toMatch(/router\.get\('\/user\/:id\/conversations', /);
    expect(code).toMatch(/const CONV_LIST_MAX = \d+;/);
  });

  it('opens a conversation only under the user it belongs to', () => {
    expect(viewer).toMatch(/if \(!UUID_RE\.test\(id\)\) return res\.status\(400\)/);
    expect(viewer).toMatch(/WHERE c\.id = \$1 AND c\.user_id = \$2/);
    expect(viewer).toMatch(/if \(!conv\) return res\.status\(404\)/);
  });

  it('caps the messages it returns and says when it did', () => {
    expect(viewer).toMatch(/LIMIT \$\{CONV_MESSAGES_MAX\}/);
    expect(viewer).toMatch(/truncated: messages\.length >= CONV_MESSAGES_MAX/);
  });

  it('logs every read, and never returns the user\'s email with the text', () => {
    expect(viewer).toMatch(/logger\.warn\('admin', `CONVERSATION VIEWED by admin:/);
    expect(viewer).toMatch(/const \{ email, \.\.\.conversation \} = conv;/);
    expect(viewer).not.toMatch(/res\.json\(\{[^}]*\bemail\b/);
  });

  it('sits behind the header-only admin token like every other admin route', () => {
    expect(SRC).toMatch(/const supplied = req\.get\('x-admin-token'\) \|\| '';/);
    expect(SRC).not.toMatch(/req\.query\.token/);
    expect(SRC.indexOf('router.use(')).toBeLessThan(SRC.indexOf("router.get('/user/:id/conversations/:convId'"));
  });
});

