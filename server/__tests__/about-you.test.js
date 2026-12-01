import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const src = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const { normalizeAbout, aboutChoices, ROLES, USE_CASES, HEARD_FROM, OTHER_MAX } = require('../aboutYou');

/**
 * About you: three optional onboarding questions (what they do, what they
 * want QuickMind for, how they heard of it), stored on the account for
 * analysis in the admin dashboard.
 */
describe('normalizeAbout', () => {
  it('keeps known answers', () => {
    expect(normalizeAbout({ role: 'product', useCases: ['meetings', 'messages'], heardFrom: 'friend' })).toEqual({
      role: 'product', roleOther: null, useCases: ['meetings', 'messages'], heardFrom: 'friend', heardOther: null, skipped: false,
    });
  });

  it('drops values the server does not know, so the dashboard never groups junk', () => {
    const a = normalizeAbout({ role: 'astronaut', useCases: ['meetings', 'teleport', 'meetings'], heardFrom: 'billboard' });
    expect(a.role).toBeNull();
    expect(a.heardFrom).toBeNull();
    expect(a.useCases).toEqual(['meetings']);   // de-duplicated too
    expect(a.skipped).toBe(false);
  });

  it('keeps "Other" text only with the Other choice, on one line, capped', () => {
    expect(normalizeAbout({ role: 'design', roleOther: 'ignored' }).roleOther).toBeNull();
    const a = normalizeAbout({ role: 'other', roleOther: '  Chief\n  of   staff  ', heardFrom: 'other', heardOther: 'x'.repeat(200) });
    expect(a.roleOther).toBe('Chief of staff');
    expect(a.heardOther).toHaveLength(OTHER_MAX);
  });

  it('strips a leading formula character, because the answers are exported to CSV', () => {
    expect(normalizeAbout({ role: 'other', roleOther: '=HYPERLINK("http://x")' }).roleOther).toBe('HYPERLINK("http://x")');
    expect(normalizeAbout({ role: 'other', roleOther: '+-@=cmd' }).roleOther).toBe('cmd');
    expect(normalizeAbout({ role: 'other', roleOther: '===' }).roleOther).toBeNull();
  });

  it('nothing picked is a skip, whatever the client sent', () => {
    expect(normalizeAbout({}).skipped).toBe(true);
    expect(normalizeAbout(null).skipped).toBe(true);
    expect(normalizeAbout({ role: 'nope', useCases: 'meetings' }).skipped).toBe(true);
  });

  it('every list has unique ids and an Other where free text is allowed', () => {
    for (const list of [ROLES, USE_CASES, HEARD_FROM]) {
      expect(new Set(list.map((x) => x.id)).size).toBe(list.length);
      for (const x of list) expect(x.label).toBeTruthy();
    }
    expect(ROLES.at(-1).id).toBe('other');
    expect(HEARD_FROM.at(-1).id).toBe('other');
    expect(aboutChoices()).toEqual({ roles: ROLES, useCases: USE_CASES, heardFrom: HEARD_FROM });
  });
});

describe('wiring', () => {
  it('the answers have columns on users', () => {
    const m = src('migrations.js');
    for (const c of ['about_role', 'about_role_other', 'about_use_cases', 'about_heard_from', 'about_heard_other', 'about_skipped', 'about_answered_at']) {
      expect(m, c).toMatch(new RegExp(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${c}\\b`));
    }
  });

  it('the route validates through the module, and a skip never erases real answers', () => {
    const r = src('routes/authRoutes.js');
    expect(r).toMatch(/router\.post\('\/onboarding\/about', authenticate/);
    expect(r).toMatch(/const a = normalizeAbout\(req\.body\);/);
    // skip: only fills what is empty
    expect(r).toMatch(/about_skipped = COALESCE\(about_skipped, true\)/);
    expect(r).toMatch(/about_answered_at = COALESCE\(about_answered_at, NOW\(\)\)/);
    // the status tells a resumed tour not to ask again
    expect(r).toMatch(/aboutDone: !!\(rows\[0\] && rows\[0\]\.about_answered_at\)/);
  });

  it('the admin dashboard reads the same lists, with a CSV export', () => {
    const a = src('routes/admin.js');
    expect(a).toMatch(/const \{ ROLES, USE_CASES, HEARD_FROM \} = require\('\.\.\/aboutYou'\);/);
    expect(a).toMatch(/router\.get\('\/about', /);
    expect(a).toMatch(/router\.get\('\/about\/responses', /);
    expect(a).toMatch(/send\(req, res, rows, 'quickmind-about-you\.csv'\)/);
  });

  it('the client can save them', () => {
    expect(src('apiClient.js')).toMatch(/request\('POST', '\/api\/auth\/onboarding\/about', answers \|\| \{\}\)/);
  });
});
