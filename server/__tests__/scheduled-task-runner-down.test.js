import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';

// 2026-10-22: a dev server whose .env named a database that was not there
// logged "Scheduled task tick failed: " (nothing after the colon) every
// minute. The colon was empty because Node's refused connection to localhost
// is an AggregateError with no message of its own. Now the reason is said,
// once, then at most every 15 minutes, and the return is said too.

const require = createRequire(import.meta.url);
const { errorText, isUnreachable } = require('../errorText');

const refused = () => {
  const e = new AggregateError([
    Object.assign(new Error('connect ECONNREFUSED ::1:5432'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }),
  ], '');
  return e;
};

describe('errors, said in words', () => {
  it('an AggregateError with no message says what is under it', () => {
    expect(refused().message).toBe('');
    expect(errorText(refused())).toBe('connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432');
    expect(errorText(new Error('boom'))).toBe('boom');
    expect(errorText(Object.assign(new Error(''), { code: 'ETIMEDOUT' }))).toBe('ETIMEDOUT');
    expect(errorText(undefined)).toBe('unknown error');
  });
  it('a database that is not there is told from a bug', () => {
    expect(isUnreachable(refused())).toBe(true);
    expect(isUnreachable(Object.assign(new Error('getaddrinfo ENOTFOUND db.example'), { code: 'ENOTFOUND' }))).toBe(true);
    expect(isUnreachable(new Error('timeout exceeded when trying to connect'))).toBe(true);
    expect(isUnreachable(new Error('column "x" does not exist'))).toBe(false);
  });
});

describe('the runner while the database is away', () => {
  const dbPath = require.resolve('../db');
  const logPath = require.resolve('../logger');
  const runnerPath = require.resolve('../scheduledTaskRunner');
  const saved = {};
  let fail, logs, Run;   // fail: what the database throws, or null when it answers

  beforeAll(() => {
    saved.db = require.cache[dbPath];
    saved.log = require.cache[logPath];
    const query = () => (fail ? Promise.reject(fail()) : Promise.resolve({ rows: [], rowCount: 0 }));
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query, connect: async () => ({ query, release() {} }) } } };
    const note = (level) => (tag, msg) => logs.push({ level, tag, msg });
    require.cache[logPath] = { id: logPath, filename: logPath, loaded: true, exports: { warn: note('warn'), info: note('info'), error: note('error'), debug: () => {} } };
    delete require.cache[runnerPath];
    Run = require('../scheduledTaskRunner');
  });
  afterAll(() => {
    delete require.cache[runnerPath];
    if (saved.db) require.cache[dbPath] = saved.db; else delete require.cache[dbPath];
    if (saved.log) require.cache[logPath] = saved.log; else delete require.cache[logPath];
  });
  beforeEach(() => { logs = []; vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-22T21:08:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it('says why, once; again after 15 minutes; and says when it is back', async () => {
    fail = refused;
    await Run.tick();
    const warns = () => logs.filter((l) => l.level === 'warn' && l.tag === 'tasks');
    expect(warns()).toHaveLength(1);
    expect(warns()[0].msg).toMatch(/^Scheduled tasks are waiting for the database \(connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127\.0\.0\.1:5432\)/);
    for (let m = 1; m <= 14; m++) { vi.setSystemTime(new Date(Date.parse('2026-10-22T21:08:00Z') + m * 60000)); await Run.tick(); }
    expect(warns()).toHaveLength(1);   // not every minute
    vi.setSystemTime(new Date('2026-10-22T21:23:00Z'));
    await Run.tick();
    expect(warns()).toHaveLength(2);
    expect(warns()[1].msg).toMatch(/15 min so far/);
    fail = null;
    vi.setSystemTime(new Date('2026-10-22T21:24:00Z'));
    await Run.tick();
    expect(logs.at(-1)).toMatchObject({ level: 'info', tag: 'tasks' });
    expect(logs.at(-1).msg).toMatch(/^The database answers again after 16 min: scheduled tasks are running\./);
  });

  it('a real failure (not a missing database) is still said every time, with its words', async () => {
    fail = () => new Error('column "next_run_at" does not exist');
    try {
      await Run.tick();
      expect(logs.filter((l) => l.level === 'warn').map((l) => l.msg)).toEqual(['Scheduled task tick failed: column "next_run_at" does not exist']);
    } finally { fail = null; }
  });
});
