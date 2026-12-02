import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const R = path.resolve(__dirname, '..');
const require_ = createRequire(import.meta.url);
const { dbConnection, hasDbParts } = require_(path.join(R, 'dbConfig.js'));
const read = (rel) => readFileSync(path.join(R, '..', rel), 'utf8');

describe('database connection resolution', () => {
  const saved = {};
  const KEYS = ['DATABASE_URL', 'DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'];
  beforeEach(() => { for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
  afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it('prefers the injected parts over DATABASE_URL when BOTH are set', () => {
    process.env.DATABASE_URL = 'postgres://stale:stalepw@old-host:5432/quickmind';
    process.env.DB_HOST = 'qm-production-pg.rds.amazonaws.com';
    process.env.DB_USER = 'qm_admin';
    process.env.DB_PASSWORD = 'fresh-from-rds';
    process.env.DB_NAME = 'quickmind';
    const c = dbConnection();
    expect(c.source).toBe('parts');
    expect(c.password).toBe('fresh-from-rds');
    expect(c.host).toBe('qm-production-pg.rds.amazonaws.com');
    expect(c.port, 'defaults to 5432 when DB_PORT is unset').toBe(5432);
  });

  it('falls back to DATABASE_URL where there is no managed instance (local, CI, pre-cutover staging)', () => {
    process.env.DATABASE_URL = 'postgres://u:p@localhost:5432/quickmind';
    const c = dbConnection();
    expect(c.source).toBe('url');
    expect(c.host).toBe('localhost');
    expect(c.user).toBe('u');
  });

  it('does not take half a set of parts — an incomplete injection must not shadow a working URL', () => {
    process.env.DATABASE_URL = 'postgres://u:p@localhost:5432/quickmind';
    process.env.DB_HOST = 'qm-production-pg.rds.amazonaws.com';
    expect(hasDbParts()).toBe(false);
    expect(dbConnection().source).toBe('url');
  });

  it('decodes percent-encoded userinfo from the URL', () => {
    process.env.DATABASE_URL = 'postgres://qm%40admin:p%40ss%2Fword@h:6543/db?sslmode=require';
    const c = dbConnection();
    expect(c.user).toBe('qm@admin');
    expect(c.password).toBe('p@ss/word');
    expect(c.port).toBe(6543);
    expect(c.database).toBe('db');
  });

  it('returns null when nothing is configured, rather than throwing deep in a pool', () => {
    expect(dbConnection()).toBeNull();
  });
});

describe('the pool and the migration runner cannot disagree', () => {
  it('both resolve through dbConfig — migrations must not parse DATABASE_URL itself', () => {
    const mig = read('server/migrations.js');
    expect(mig).toMatch(/require\('\.\/dbConfig'\)/);
    expect(mig, 'no independent URL parsing left').not.toMatch(/new URL\(process\.env\.DATABASE_URL\)/);
    const db = read('server/db.js');
    expect(db).toMatch(/require\('\.\/dbConfig'\)/);
    expect(db).not.toMatch(/connectionString:/);
  });
});
