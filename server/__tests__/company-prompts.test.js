import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.resolve(SERVER, p), 'utf8');

const CO = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ME = '33333333-3333-4333-8333-333333333333';
const YOU = '44444444-4444-4444-8444-444444444444';
const P_ALL = '55555555-5555-4555-8555-555555555555';
const P_YOU = '66666666-6666-4666-8666-666666666666';
const P_OFF = '77777777-7777-4777-8777-777777777777';
const P_OTHER = '88888888-8888-4888-8888-888888888888';

const paths = { db: require.resolve('../db'), logger: require.resolve('../logger') };
const RELOAD = [require.resolve('../companyFeatures'), require.resolve('../companyPrompts')];
const saved = {};
const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

let switches;
let prompts;
let members;

function visible(r, uid) {
  return !r.audience.users || r.audience.users.includes(uid);
}

async function query(sql, p = []) {
  if (/^SELECT feature, enabled, updated_at FROM company_features WHERE company_id = \$1$/.test(sql)) {
    return { rows: (switches.get(p[0]) || []).map(([feature, enabled]) => ({ feature, enabled, updated_at: new Date() })) };
  }
  if (/FROM company_prompts\s+WHERE company_id = \$1 AND id = \$2 AND enabled/.test(sql)) {
    return { rows: prompts.filter((r) => r.company_id === p[0] && r.id === p[1] && r.enabled && visible(r, p[2])).map((r) => ({ id: r.id })) };
  }
  if (/FROM company_prompts\s+WHERE company_id = \$1 AND enabled/.test(sql)) {
    return { rows: prompts.filter((r) => r.company_id === p[0] && r.enabled && visible(r, p[1])) };
  }
  if (/SELECT user_id FROM company_members/.test(sql)) {
    return { rows: p[1].filter((u) => members.includes(u)).map((user_id) => ({ user_id })) };
  }
  throw new Error(`unexpected SQL: ${sql}`);
}

let P;
let F;
const recorded = [];
const ledger = { recordTool: (t) => recorded.push(t) };

beforeAll(() => {
  fake(paths.db, { pool: { query } });
  fake(paths.logger, { info() {}, warn() {}, error() {}, debug() {} });
  for (const p of RELOAD) { saved[p] = require.cache[p]; delete require.cache[p]; }
  F = require('../companyFeatures');
  P = require('../companyPrompts');
});

afterAll(() => {
  for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
});

beforeEach(() => {
  F.bust();
  recorded.length = 0;
  switches = new Map([[CO, [['promptLibrary', true]]]]);
  members = [ME, YOU];
  const row = (id, company_id, extra = {}) => ({
    id, company_id, title: `t ${id.slice(0, 4)}`, prompt: 'p', attachment_hint: null, audience: { all: true }, enabled: true, position: 0,
    created_at: new Date(), updated_at: new Date(), ...extra,
  });
  prompts = [
    row(P_ALL, CO),
    row(P_YOU, CO, { audience: { users: [YOU] } }),
    row(P_OFF, CO, { enabled: false }),
    row(P_OTHER, OTHER),
  ];
});

describe('the prompt library switch', () => {
  it('is off until the provider turns it on', () => {
    expect(F.FEATURES.promptLibrary.offUnlessSet).toBe(true);
    expect(F.view([]).promptLibrary).toEqual({ on: false, since: null });
  });

  it('never adds a line to the model\'s prompt, on or off', () => {
    const off = Object.fromEntries(F.KEYS.map((k) => [k, { on: k !== 'promptLibrary', since: null }]));
    expect(F.offNote(off)).not.toMatch(/TURNED OFF BY THE ORGANIZATION/);
    expect(F.offNote(off)).not.toMatch(/prompt/i);
  });
});

describe('cleaning what an admin sends', () => {
  it('keeps the title on one line, keeps line breaks in the prompt and drops control characters', () => {
    expect(P.clean({ title: ' Board\nreport\u0007 ', prompt: 'Line one\r\nLine two\u0000\n\n\n\nend' })).toEqual({
      title: 'Board report', prompt: 'Line one\nLine two\n\nend', attachmentHint: null, audience: { all: true }, enabled: true, skillId: null,
    });
  });

  it('refuses a missing or too long title or prompt, and a long hint', () => {
    expect(() => P.clean({ prompt: 'x' })).toThrow(expect.objectContaining({ code: 'no_title', status: 400 }));
    expect(() => P.clean({ title: 'x' })).toThrow(expect.objectContaining({ code: 'no_prompt' }));
    expect(() => P.clean({ title: 'x'.repeat(81), prompt: 'x' })).toThrow(expect.objectContaining({ code: 'title_long' }));
    expect(() => P.clean({ title: 'x', prompt: 'x'.repeat(4001) })).toThrow(expect.objectContaining({ code: 'prompt_long' }));
    expect(() => P.clean({ title: 'x', prompt: 'x', attachmentHint: 'x'.repeat(201) })).toThrow(expect.objectContaining({ code: 'hint_long' }));
  });

  it('takes an audience of everyone or a list of people, nothing else', () => {
    expect(P.cleanAudience(undefined)).toEqual({ all: true });
    expect(P.cleanAudience({ users: [YOU.toUpperCase(), YOU] })).toEqual({ users: [YOU] });
    for (const bad of [[], 'all', { users: [] }, { users: ['nope'] }, { all: true, users: [YOU] }]) {
      expect(() => P.cleanAudience(bad)).toThrow(expect.objectContaining({ code: 'bad_audience' }));
    }
  });

  it('a change needs at least one field, and enabled must be true or false', () => {
    expect(() => P.clean({}, { partial: true })).toThrow(expect.objectContaining({ code: 'nothing_to_change' }));
    expect(() => P.clean({ enabled: 'yes' }, { partial: true })).toThrow(expect.objectContaining({ code: 'bad_enabled' }));
    expect(P.clean({ enabled: false }, { partial: true })).toEqual({ enabled: false });
  });

  it('refuses an audience with people from outside the organization', async () => {
    await expect(P.add(CO, ME, { title: 'x', prompt: 'y', audience: { users: [YOU, OTHER] } }))
      .rejects.toMatchObject({ code: 'not_members', status: 400 });
  });
});

describe('what a member sees', () => {
  it('only enabled prompts of their organization meant for them', async () => {
    expect((await P.listForUser(CO, ME)).map((r) => r.id)).toEqual([P_ALL]);
    expect((await P.listForUser(CO, YOU)).map((r) => r.id)).toEqual([P_ALL, P_YOU]);
    expect(Object.keys((await P.listForUser(CO, ME))[0]).sort()).toEqual(['attachmentHint', 'id', 'prompt', 'skillId', 'skillName', 'title']);
  });
});

describe('a use is one row in the usage ledger', () => {
  it('records a prompt of the person\'s own organization', async () => {
    expect(await P.recordUse(CO, YOU, P_YOU, { ledger })).toBe(true);
    expect(recorded).toEqual([{ kind: 'tool', source: 'prompt-library', tool: P_YOU, companyId: CO, userId: YOU, ok: true }]);
  });

  it('ignores a prompt of another organization, a disabled one, one not meant for the person, or a bad id', async () => {
    expect(await P.recordUse(CO, ME, P_OTHER, { ledger })).toBe(false);
    expect(await P.recordUse(CO, ME, P_OFF, { ledger })).toBe(false);
    expect(await P.recordUse(CO, ME, P_YOU, { ledger })).toBe(false);
    expect(await P.recordUse(CO, ME, 'not-an-id', { ledger })).toBe(false);
    expect(recorded).toEqual([]);
  });

  it('records nothing while the switch is off', async () => {
    switches = new Map();
    expect(await P.recordUse(CO, ME, P_ALL, { ledger })).toBe(false);
    expect(recorded).toEqual([]);
  });
});

describe('the wiring', () => {
  const ent = read('routes/enterprise.js');
  const admin = read('routes/admin.js');
  const ai = read('routes/ai.js');

  it('members read the library; it is empty while the switch is off', () => {
    expect(ent).toMatch(/router\.get\('\/prompts', authenticate, requireMember,\n\s+companyFeatures\.requireFeature\('promptLibrary', \{ whenOff: \(_req, res\) => res\.json\(\{ prompts: \[\], off: true \}\) \}\),/);
  });

  it('only admins manage it, and only while the switch is on', () => {
    expect(ent).toMatch(/const promptsOn = companyFeatures\.requireFeature\('promptLibrary'\);/);
    for (const r of ["get\\('/prompts/manage'", "post\\('/prompts'", "put\\('/prompts/order'", "patch\\('/prompts/:id'", "delete\\('/prompts/:id'"]) {
      expect(ent, r).toMatch(new RegExp(`router\\.${r}, authenticate, requireAdmin, promptsOn,`));
    }
    expect(ent).toMatch(/audit\(req, 'prompt\.add'/);
    expect(ent).toMatch(/audit\(req, 'prompt\.remove'/);
  });

  it('the provider manages it through the staff API', () => {
    for (const r of ["get\\('/companies/:id/prompts'", "post\\('/companies/:id/prompts'", "patch\\('/companies/:id/prompts/:promptId'", "delete\\('/companies/:id/prompts/:promptId'"]) {
      expect(admin, r).toMatch(new RegExp(`router\\.${r}, async`));
    }
  });

  it('a command with a promptId records the use, not when it continues an answer', () => {
    expect(ai).toMatch(/if \(req\.company && !_continuing && req\.body\?\.promptId\) require\('\.\.\/companyPrompts'\)\.recordUse\(req\.company\.id, userId, req\.body\.promptId\)/);
  });

  it('the table is per company, with row-level security', () => {
    const m = read('migrations.js');
    expect(m).toMatch(/CREATE TABLE IF NOT EXISTS company_prompts \(/);
    expect(m).toMatch(/company_id\s+UUID NOT NULL REFERENCES companies\(id\) ON DELETE CASCADE,\n\s+title/);
    expect(m).toMatch(/ALTER TABLE company_prompts ENABLE ROW LEVEL SECURITY/);
  });
});
