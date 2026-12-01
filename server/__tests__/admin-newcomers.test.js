import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The admin "Newcomers" dashboard: the newcomer endpoints show what new users
 * DID (activity, counts, dates). Reading a conversation's text is a separate,
 * deliberate viewer (bottom of routes/admin.js) whose safeguards are pinned in
 * the last block below.
 */
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = readFileSync(path.resolve(SERVER, 'routes/admin.js'), 'utf8');
const block = SRC.slice(SRC.indexOf('// ── Newcomers:'), SRC.indexOf('module.exports'));
// The code without its comments, so an explanatory "content" doesn't trip it.
const code = block.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');

describe('admin newcomers endpoints', () => {
  it('exist behind the same admin-token router', () => {
    expect(block).toMatch(/router\.get\('\/newcomers'/);
    expect(block).toMatch(/router\.get\('\/user\/:id\/activity'/);
    // the token gate is router-wide and comes first
    expect(SRC.indexOf("req.get('x-admin-token')")).toBeLessThan(SRC.indexOf("router.get('/newcomers'"));
  });

  it('validates the user id before querying', () => {
    expect(block).toMatch(/if \(!UUID_RE\.test\(id\)\) return res\.status\(400\)/);
  });
});

/**
 * Production ran with ADMIN_API_TOKEN = "unused", a filler value, so the
 * admin API (plan changes, two-step resets, every user's email) opened for
 * anyone who guessed it. A token shorter than 32 characters now keeps the
 * whole router off.
 */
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

/**
 * Conversations in the dashboard are ACTIVITY: when each started, when it was
 * last used, how long it is, where it came from. A version that returned each
 * conversation's messages and title reached main and failed the content guard
 * above, so these pin the shape that replaced it.
 */
describe('the admin conversation viewer keeps its safeguards', () => {
  // The operator chose to read conversations from the admin page (one
  // conversation at a time, for a user picked on the dashboard). These pin the
  // guard rails that viewer was built with, so they cannot quietly erode:
  // scoped to the user in the path, capped, every read logged, no email in the
  // payload, and the same header-only admin token as the rest of the router.
  const one = code.slice(code.indexOf("router.get('/user/:id/conversations/:convId'"));
  const viewer = one.slice(0, one.indexOf('\n});') + 4);

  it('lists one user\'s conversations, by validated id, capped', () => {
    expect(code).toMatch(/router\.get\('\/user\/:id\/conversations', /);
    expect(code).toMatch(/const CONV_LIST_MAX = \d+;/);
  });

  it('opens a conversation only under the user it belongs to', () => {
    expect(viewer).toMatch(/if \(!UUID_RE\.test\(id\)\) return res\.status\(400\)/);
    expect(viewer).toMatch(/WHERE c\.id = \$1 AND c\.user_id = \$2/);   // someone else's id → 404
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
    expect(SRC).toMatch(/header ONLY/);
    expect(SRC.indexOf('router.use(')).toBeLessThan(SRC.indexOf("router.get('/user/:id/conversations/:convId'"));
  });
});

