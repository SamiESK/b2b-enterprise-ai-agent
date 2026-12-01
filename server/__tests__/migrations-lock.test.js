import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── Boot-migration serialization (ADR 0007 phase 2) ──────────────────────────
//
// ECS rolling deploys boot replacement tasks alongside old ones; with
// desired_count > 1, several tasks run migrations concurrently. The statements
// are idempotent, but concurrent CREATE INDEX / DO $$ blocks can deadlock. A
// session-scoped pg_advisory_lock serializes the runners and dies with the
// session (a crashed runner can't wedge the next boot). runMigrations needs a
// live DB, so — like memory-*.test.js — these are source-shape assertions.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(__dirname, '..', 'migrations.js'), 'utf8');
const noComments = src.replace(/\/\*[\s\S]*?\*\//g, '\n').replace(/(^|[^:"'`\\])\/\/[^\n]*/g, '$1');
const squeezed = noComments.replace(/\s+/g, '');

describe('runMigrations advisory lock', () => {
  it('takes a session advisory lock before the first statement', () => {
    expect(squeezed).toContain("conn.query('SELECTpg_advisory_lock($1)',[MIGRATION_LOCK_KEY])");
    // …and it precedes the statement loop.
    const lockAt = squeezed.indexOf('pg_advisory_lock');
    const loopAt = squeezed.indexOf('for(constsqlofSTATEMENTS)');
    expect(lockAt).toBeGreaterThan(-1);
    expect(loopAt).toBeGreaterThan(lockAt);
  });

  it('holds ONE session for the lock and every statement', () => {
    // Advisory locks are session-scoped; queries must run on the single
    // checked-out connection, never on the pool (which could hand a
    // different session per query).
    expect(squeezed).toContain('constconn=awaitclient.connect();');
    // No pool-level query calls between connect and the finally.
    const body = squeezed.slice(squeezed.indexOf('constconn=awaitclient.connect()'));
    expect(body).not.toContain('awaitclient.query(');
  });

  it('resolves credentials through dbConfig, never by parsing DATABASE_URL here', () => {
    // The decode itself now lives in dbConfig.js (and is tested in
    // db-config.test.js): WHATWG URL returns username/password STILL
    // percent-encoded, and passing them raw authenticates as the literal
    // encoded form — which bit for real on the RDS-managed password
    // ("password authentication failed for user qm_admin").
    //
    // Migrations MUST share that resolver rather than keep their own copy.
    // They are the first thing to touch the database, so a credential that
    // differs from the pool's kills the whole task here — exactly what a
    // stale DATABASE_URL did after RDS rotated the password underneath it.
    expect(squeezed).toContain("require('./dbConfig')");
    expect(squeezed).not.toContain('newURL(process.env.DATABASE_URL)');
    expect(squeezed).toContain('user:dbConn.user');
    expect(squeezed).toContain('password:dbConn.password');
  });

  it('unlocks in finally and releases the session', () => {
    const fin = squeezed.slice(squeezed.indexOf('finally{', squeezed.indexOf('MIGRATION_LOCK_KEY')));
    expect(fin).toContain('pg_advisory_unlock($1)');
    expect(fin).toContain('conn.release();');
    expect(fin).toContain('awaitclient.end();');
  });
});

describe('db.js RDS TLS handling', () => {
  const dbSrc = readFileSync(path.join(__dirname, '..', 'db.js'), 'utf8');
  const dbSq = dbSrc.replace(/\/\*[\s\S]*?\*\//g, '\n').replace(/(^|[^:"'`\\])\/\/[^\n]*/g, '$1').replace(/\s+/g, '');

  it('strips sslmode from the URL — the explicit ssl option is the single source of truth', () => {
    // pg >= 8.15 lets a URL sslmode OVERRIDE the explicit ssl option with
    // verify-full semantics; the RDS CA is not in Node's trust store, so the
    // first RDS boot failed health with "self-signed certificate in
    // certificate chain". The URL keeps its standard form for psql/pg_dump.
    // The strip moved into dbConfig.js with the rest of the connection
    // resolution; db.js now hands pg discrete fields, which never carry an
    // sslmode at all — so the override this guards against cannot arise on
    // the parts path, and dbConfig still strips it on the URL path.
    const cfgSq = readFileSync(path.join(__dirname, '..', 'dbConfig.js'), 'utf8').replace(/\s+/g, '');
    expect(cfgSq).toContain("u.searchParams.delete('sslmode')");
    expect(dbSq).toContain('ssl:sslConfig');
    expect(dbSq, 'no connection string means no sslmode to override it').not.toContain('connectionString:');
  });
});
