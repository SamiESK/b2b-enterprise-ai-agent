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

/**
 * THE 7-DAY LANDMINE.
 *
 * RDS manages the master password and rotates it every 7 days
 * (infra/terraform/rds.tf). The app's `quickmind/<env>/DATABASE_URL` secret
 * holds a COPY of that password, taken by hand at cutover, and the copy does
 * not follow the rotation.
 *
 * The password rotated on 2026-09-02 at 21:16 EDT. The next deploy's tasks
 * each logged
 *     Migration failed: password authentication failed for user "qm_admin"
 * and died, while the tasks already running kept serving on connections opened
 * BEFORE the rotation — so the service looked healthy and only a deploy
 * revealed it. ECS rolled back, `wait services-stable` returned 0, and the
 * deploy reported success.
 *
 * The fix is structural: the password comes from the RDS-managed secret at
 * task start, and the discrete parts WIN over DATABASE_URL. These tests pin
 * the precedence, because getting it backwards restores the exact bug.
 */
describe('database connection resolution', () => {
  const saved = {};
  const KEYS = ['DATABASE_URL', 'DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'];
  beforeEach(() => { for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
  afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it('prefers the injected parts over DATABASE_URL when BOTH are set', () => {
    // This is the whole point. In production both ARE set: DATABASE_URL is the
    // old hand-maintained secret and the parts come from RDS. If the URL wins,
    // every task after a rotation authenticates with a dead password.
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
    process.env.DB_HOST = 'qm-production-pg.rds.amazonaws.com';   // but no password
    expect(hasDbParts()).toBe(false);
    expect(dbConnection().source).toBe('url');
  });

  it('decodes percent-encoded userinfo from the URL', () => {
    // A URL carries userinfo encoded, and an RDS-generated password is full of
    // the characters that need encoding. Handing pg the still-encoded form
    // authenticates as the literal encoded string — this broke the first RDS
    // boot. The parts path never goes through a URL at all.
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
    // Migrations run BEFORE the server listens, so they are the first thing to
    // touch the database: if they authenticate differently from the pool, the
    // whole task dies there and the pool's config never even gets a chance.
    const mig = read('server/migrations.js');
    expect(mig).toMatch(/require\('\.\/dbConfig'\)/);
    expect(mig, 'no independent URL parsing left').not.toMatch(/new URL\(process\.env\.DATABASE_URL\)/);
    const db = read('server/db.js');
    expect(db).toMatch(/require\('\.\/dbConfig'\)/);
    expect(db).not.toMatch(/connectionString:/);
  });
});
