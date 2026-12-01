import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

/**
 * A NEW SIGNUP IS FREE, NOT PRO.
 *
 * A "measurement phase" migration made every user Pro — a one-time backfill
 * of existing rows plus `ALTER TABLE users ALTER COLUMN plan SET DEFAULT
 * 'pro'` — so real usage would flow before billing existed. db/users.js's
 * upsertUser INSERTs a new row with no `plan` column at all, so the table's
 * DEFAULT is the only thing deciding a new account's plan; there is no
 * fallback anywhere in JS.
 *
 * Stripe went live and top-ups shipped, so a later migration sets the
 * default back to 'free' — appended, never rewriting the earlier statements
 * (migrations are an append-only log; the old lines are what actually ran in
 * production and must stay legible as that history). This pins the ORDER:
 * 'free' must be the LAST default set for new rows to actually get it, and
 * pins that the insert path has no plan value of its own to override it.
 */
describe('signup plan default — measurement-phase Pro rollback', () => {
  const migrations = read('migrations.js');
  const users = read('db/users.js');

  it("the LAST column default set for new rows is 'free'", () => {
    const defaults = [...migrations.matchAll(/ALTER TABLE users ALTER COLUMN plan SET DEFAULT '(\w+)'/g)]
      .map((m) => m[1]);
    expect(defaults.length, 'no plan default migration found at all').toBeGreaterThan(0);
    expect(defaults[defaults.length - 1]).toBe('free');
  });

  it("the historical 'pro' default is still in the file — migrations are append-only, never edited after they ran", () => {
    expect(migrations).toContain(`ALTER TABLE users ALTER COLUMN plan SET DEFAULT 'pro'`);
  });

  it('a new signup INSERT names no plan column, so it has nothing to override the table default with', () => {
    const insert = users.slice(users.indexOf('INSERT INTO users'), users.indexOf('RETURNING id'));
    expect(insert).not.toMatch(/\bplan\b/);
  });

  it('does not touch existing rows — no bulk UPDATE alongside the new default', () => {
    const at = migrations.indexOf(`ALTER TABLE users ALTER COLUMN plan SET DEFAULT 'free'`);
    // The 200 chars around the new default line contain no UPDATE users — the
    // whole point is this migration changes only what NEW rows get.
    const around = migrations.slice(Math.max(0, at - 800), at);
    expect(around).not.toMatch(/UPDATE users SET plan/);
  });
});
