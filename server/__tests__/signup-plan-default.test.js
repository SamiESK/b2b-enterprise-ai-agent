import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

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
    const around = migrations.slice(migrations.indexOf(`ALTER TABLE users ALTER COLUMN plan SET DEFAULT 'pro'`), at);
    expect(around.length).toBeGreaterThan(0);
    expect(around).not.toMatch(/UPDATE users SET plan/);
  });
});
