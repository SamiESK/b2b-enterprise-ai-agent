import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const P = require('../companyPolicies');

// What a company's admins decide for everyone (ADR 0037, addendum
// 2026-11-06): screen context, MagicDot and the running apps in the + menu,
// each one of four choices. The owner: "screen context and magicdot should be
// turned off by default. for people who already use it, and new installs" and
// "admins should be able to lock these three settings for everyone".

describe('the choices', () => {
  it('are four, and the defaults are screen context and MagicDot off, running apps on, none locked', () => {
    expect(P.CHOICES).toEqual(['on-locked', 'on', 'off', 'off-locked']);
    expect(P.DEFAULTS).toEqual({ screenContext: 'off', magicDot: 'off', runningApps: 'on' });
    expect(Object.isFrozen(P.DEFAULTS)).toBe(true);
  });

  it('read as on/off and locked', () => {
    expect(P.choiceOut('on-locked', null)).toMatchObject({ choice: 'on-locked', on: true, locked: true, since: null });
    expect(P.choiceOut('on', null)).toMatchObject({ on: true, locked: false });
    expect(P.choiceOut('off', null)).toMatchObject({ on: false, locked: false });
    expect(P.choiceOut('off-locked', null)).toMatchObject({ on: false, locked: true });
  });

  it('a value the table cannot hold reads as nothing chosen, never as on', () => {
    expect(P.choiceOut('maybe', null)).toEqual({ choice: null, on: false, locked: false, since: null });
  });
});

describe('the policy every member reads', () => {
  const NOW = new Date('2026-11-06T12:00:00Z');

  it('is the defaults, never changed, when the company never set one', () => {
    expect(P.view(null, { now: NOW })).toEqual({
      screenContext: { choice: 'off', on: false, locked: false, since: null },
      magicDot: { choice: 'off', on: false, locked: false, since: null },
      runningApps: { choice: 'on', on: true, locked: false, since: null },
      updatedAt: null,
      now: '2026-11-06T12:00:00.000Z',
    });
  });

  it('carries when each choice last changed, and the server clock', () => {
    const row = {
      screen_context: 'off-locked', screen_context_at: new Date('2026-11-06T10:00:00Z'),
      magic_dot: 'on', magic_dot_at: null,
      running_apps: 'on', running_apps_at: '2026-11-05T09:00:00Z',
      updated_at: new Date('2026-11-06T10:00:00Z'),
    };
    const v = P.view(row, { now: NOW });
    expect(v.screenContext).toEqual({ choice: 'off-locked', on: false, locked: true, since: '2026-11-06T10:00:00.000Z' });
    expect(v.magicDot).toEqual({ choice: 'on', on: true, locked: false, since: null });
    expect(v.runningApps.since).toBe('2026-11-05T09:00:00.000Z');
    expect(v.updatedAt).toBe('2026-11-06T10:00:00.000Z');
    expect(v.now).toBe('2026-11-06T12:00:00.000Z');
  });
});

describe('what an admin may send', () => {
  it('takes any of the three, each one of the four choices', () => {
    expect(P.cleanPatch({ magicDot: 'on-locked' })).toEqual({ magicDot: 'on-locked' });
    expect(P.cleanPatch({ screenContext: 'off', magicDot: 'on', runningApps: 'off-locked' }))
      .toEqual({ screenContext: 'off', magicDot: 'on', runningApps: 'off-locked' });
  });

  it('leaves out keys it does not know (a company id in the body names nothing)', () => {
    expect(P.cleanPatch({ runningApps: 'off', companyId: 'x', screen_context: 'on' })).toEqual({ runningApps: 'off' });
  });

  it('refuses a bad choice whole, so a typo never half-applies', () => {
    for (const bad of ['ON', 'locked', true, 1, null, '']) {
      expect(() => P.cleanPatch({ magicDot: 'on', screenContext: bad })).toThrow(expect.objectContaining({ status: 400, code: 'bad_choice' }));
    }
  });

  it('refuses nothing to change', () => {
    for (const body of [{}, null, undefined, 'on', { other: 'on' }]) {
      expect(() => P.cleanPatch(body)).toThrow(expect.objectContaining({ status: 400, code: 'nothing_to_change' }));
    }
  });
});

describe('the store', () => {
  const CO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
  const fakeDb = (rows = []) => {
    const calls = [];
    return { calls, query: async (sql, params) => { calls.push([sql, params]); return { rows }; } };
  };

  it('reads only the caller\'s company, by its id', async () => {
    const db = fakeDb();
    await P.forCompany(CO.toUpperCase(), { db });
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0][1]).toEqual([CO]);
  });

  it('refuses an id that is not one before touching the database', async () => {
    const db = fakeDb();
    await expect(P.forCompany("x' OR 1=1 --", { db })).rejects.toMatchObject({ status: 404, code: 'not_found' });
    await expect(P.set('', { magicDot: 'on' }, { db })).rejects.toMatchObject({ status: 404 });
    expect(db.calls).toHaveLength(0);
  });

  it('an admin\'s save sends the changed choices, keeps the rest, and names the admin', async () => {
    const db = fakeDb();
    await P.set(CO, { runningApps: 'off-locked' }, { by: 'admin-1', db });
    const [sql, params] = db.calls[0];
    expect(sql).toMatch(/INSERT INTO company_policies/);
    // the company, the three new choices (NULL = keep), the three defaults, the admin
    expect(params).toEqual([CO, null, null, 'off-locked', 'off', 'off', 'on', 'admin-1']);
    // only a choice that CHANGED gets a new `since`
    expect(sql).toMatch(/running_apps_at\s+=\s+CASE WHEN \$4::text IS NOT NULL AND \$4::text <> p\.running_apps THEN NOW\(\) ELSE p\.running_apps_at END/);
  });

  it('nothing in what an admin is told names the product', () => {
    for (const m of Object.values(P.MESSAGES)) expect(m).not.toMatch(/quick\s?mind/i);
  });
});
