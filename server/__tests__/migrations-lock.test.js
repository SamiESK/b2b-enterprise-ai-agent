import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(__dirname, '..', 'migrations.js'), 'utf8');
const noComments = src.replace(/\/\*[\s\S]*?\*\//g, '\n').replace(/(^|[^:"'`\\])\/\/[^\n]*/g, '$1');
const squeezed = noComments.replace(/\s+/g, '');

describe('runMigrations advisory lock', () => {
  it('takes a session advisory lock before the first statement', () => {
    expect(squeezed).toContain("conn.query('SELECTpg_advisory_lock($1)',[MIGRATION_LOCK_KEY])");
    const lockAt = squeezed.indexOf('pg_advisory_lock');
    const loopAt = squeezed.indexOf('for(constsqlofSTATEMENTS)');
    expect(lockAt).toBeGreaterThan(-1);
    expect(loopAt).toBeGreaterThan(lockAt);
  });

  it('holds ONE session for the lock and every statement', () => {
    expect(squeezed).toContain('constconn=awaitclient.connect();');
    const body = squeezed.slice(squeezed.indexOf('constconn=awaitclient.connect()'));
    expect(body).not.toContain('awaitclient.query(');
  });

  it('resolves credentials through dbConfig, never by parsing DATABASE_URL here', () => {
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
    const cfgSq = readFileSync(path.join(__dirname, '..', 'dbConfig.js'), 'utf8').replace(/\s+/g, '');
    expect(cfgSq).toContain("u.searchParams.delete('sslmode')");
    expect(dbSq).toContain('ssl:sslConfig');
    expect(dbSq, 'no connection string means no sslmode to override it').not.toContain('connectionString:');
  });
});
