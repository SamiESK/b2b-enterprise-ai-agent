import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const CO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
const OTHER = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';

const paths = { db: require.resolve('../db'), logger: require.resolve('../logger'), mod: require.resolve('../companyFeatures') };
const saved = {};
const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

const rows = new Map();
let reads = 0;
let failReads = false;

async function query(sql, p = []) {
  if (/^SELECT feature, enabled, updated_at FROM company_features WHERE company_id = \$1$/.test(sql)) {
    reads += 1;
    if (failReads) throw new Error('connection refused');
    return { rows: [...rows.values()].filter((r) => r.company_id === p[0]) };
  }
  if (/INSERT INTO company_features/.test(sql)) {
    expect(sql).toMatch(/ON CONFLICT \(company_id, feature\)/);
    rows.set(`${p[0]}|${p[1]}`, { company_id: p[0], feature: p[1], enabled: p[2], updated_at: new Date('2026-12-03T10:00:00Z') });
    return { rows: [], rowCount: 1 };
  }
  throw new Error(`unexpected SQL: ${sql}`);
}

let F;
beforeAll(() => {
  fake(paths.db, { pool: { query } });
  fake(paths.logger, { info() {}, warn() {}, error() {}, debug() {} });
  saved[paths.mod] = require.cache[paths.mod];
  delete require.cache[paths.mod];
  F = require('../companyFeatures');
});

afterAll(() => {
  for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
});

beforeEach(() => { rows.clear(); reads = 0; failReads = false; F.bust(); });

function call(mw, req) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(b) { resolve({ status: this.statusCode, body: b, next: false }); return this; },
    };
    Promise.resolve(mw(req, res, () => resolve({ next: true }))).catch((e) => resolve({ error: e }));
  });
}

describe('the switches', () => {
  it('are voice, the daily brief, data analysis, the prompt library, the company library, long tasks, canvas, web files, tool chaining, company skills, skill proposals and Arabic text', () => {
    expect(F.KEYS).toEqual(['voice', 'dailyBrief', 'dataAnalysis', 'promptLibrary', 'library', 'longTasks', 'canvas', 'webFiles', 'toolChaining', 'skills', 'skillProposals', 'arabicText']);
  });

  it('are on for a company that has no rows, except data analysis, the two libraries, long tasks, canvas, web files, tool chaining, skills, skill proposals and Arabic text, which are off until turned on', async () => {
    const none = { voice: { on: true, since: null }, dailyBrief: { on: true, since: null }, dataAnalysis: { on: false, since: null }, promptLibrary: { on: false, since: null }, library: { on: false, since: null }, longTasks: { on: false, since: null }, canvas: { on: false, since: null }, webFiles: { on: false, since: null }, toolChaining: { on: false, since: null }, skills: { on: false, since: null }, skillProposals: { on: false, since: null }, arabicText: { on: false, since: null } };
    expect(F.view([])).toEqual(none);
    expect(await F.forCompany(CO)).toEqual(none);
    expect(await F.isOn(CO, 'dataAnalysis')).toBe(false);
  });

  it('data analysis is on once it is turned on, and off again when turned off', async () => {
    expect((await F.set(CO, { dataAnalysis: true })).changed).toEqual(['dataAnalysis']);
    expect(await F.isOn(CO, 'dataAnalysis')).toBe(true);
    expect(await F.isOn(OTHER, 'dataAnalysis')).toBe(false);
    await F.set(CO, { dataAnalysis: false });
    expect(await F.isOn(CO, 'dataAnalysis')).toBe(false);
  });

  it('a company id that is not one reads as no such organization', async () => {
    await expect(F.forCompany('nope')).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });
});

describe('what may be sent to change them', () => {
  it('true or false per known feature', () => {
    expect(F.cleanPatch({ voice: false, dailyBrief: true })).toEqual({ voice: false, dailyBrief: true });
  });

  it('refuses an unknown feature, a non-boolean, and an empty body', () => {
    expect(() => F.cleanPatch({ meetings: false })).toThrow(expect.objectContaining({ status: 400, code: 'bad_feature' }));
    for (const v of ['off', 0, null, 'false']) expect(() => F.cleanPatch({ voice: v })).toThrow(expect.objectContaining({ code: 'bad_value' }));
    for (const b of [{}, null, undefined, [], 'voice']) expect(() => F.cleanPatch(b)).toThrow(expect.objectContaining({ code: 'nothing_to_change' }));
  });
});

describe('turning one off', () => {
  it('changes only that company and that feature, and says what changed', async () => {
    const r = await F.set(CO, { voice: false });
    expect(r.changed).toEqual(['voice']);
    expect(r.features.voice).toEqual({ on: false, since: '2026-12-03T10:00:00.000Z' });
    expect(r.features.dailyBrief.on).toBe(true);
    expect(await F.isOn(OTHER, 'voice')).toBe(true);
  });

  it('setting the same value again changes nothing', async () => {
    await F.set(CO, { voice: false });
    expect((await F.set(CO, { voice: false })).changed).toEqual([]);
  });
});

describe('the check the routes use', () => {
  it('reads once per 30 seconds per company', async () => {
    const t = Date.now();
    await F.current(CO, { now: t });
    await F.current(CO, { now: t + 29_000 });
    expect(reads).toBe(1);
    await F.current(CO, { now: t + 31_000 });
    expect(reads).toBe(2);
  });

  it('a change is seen at once, not after the cache runs out', async () => {
    expect(await F.isOn(CO, 'voice')).toBe(true);
    await F.set(CO, { voice: false });
    expect(await F.isOn(CO, 'voice')).toBe(false);
  });

  it('when the database cannot be read it keeps the last known switches', async () => {
    await F.set(CO, { voice: false });
    const t = Date.now();
    await F.current(CO, { now: t });
    failReads = true;
    expect((await F.current(CO, { now: t + 60_000 })).voice.on).toBe(false);
  });

  it('with nothing known it refuses rather than guess', async () => {
    failReads = true;
    await expect(F.current(CO)).rejects.toMatchObject({ status: 503, code: 'feature_unverified' });
  });
});

describe('the route gate', () => {
  it('lets through a person outside any company', async () => {
    await F.set(CO, { voice: false });
    expect(await call(F.requireFeature('voice'), {})).toEqual({ next: true });
  });

  it('lets through a company with the feature on', async () => {
    await F.set(CO, { voice: false });
    expect(await call(F.requireFeature('voice'), { company: { id: OTHER } })).toEqual({ next: true });
    expect(await call(F.requireFeature('dailyBrief'), { company: { id: CO } })).toEqual({ next: true });
  });

  it('refuses a company with the feature off, in words the app shows', async () => {
    await F.set(CO, { voice: false });
    expect(await call(F.requireFeature('voice'), { company: { id: CO } })).toEqual({
      status: 403, next: false,
      body: { error: 'Voice is turned off for your organization.', code: 'feature_off', feature: 'voice' },
    });
  });

  it('answers with the route\'s own reply when it has one', async () => {
    await F.set(CO, { dailyBrief: false });
    const mw = F.requireFeature('dailyBrief', { whenOff: (_req, res) => res.json({ brief: null, off: true }) });
    expect(await call(mw, { company: { id: CO } })).toEqual({ status: 200, body: { brief: null, off: true }, next: false });
  });

  it('refuses with 503 when it cannot tell', async () => {
    failReads = true;
    const r = await call(F.requireFeature('voice'), { company: { id: CO } });
    expect(r).toMatchObject({ status: 503, body: { code: 'feature_unverified' } });
  });

  it('an unknown feature is a programming error, caught at start-up', () => {
    expect(() => F.requireFeature('meetings')).toThrow(/unknown feature/);
  });
});
