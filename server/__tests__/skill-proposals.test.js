import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const P = require('../skillProposals');
const A = require('../agent/analysisLoop');
const S = require('../companySkills');
const HERE = path.dirname(fileURLToPath(import.meta.url));

const CO = '11111111-1111-4111-8111-111111111111';
const ME = '33333333-3333-4333-8333-333333333333';
const FILES = [{ name: 'march.csv', text: 'Region,Amount\nNorth,5\n' }];
const OK = { okRuns: 1, runs: 1, program: 'import pandas as pd\ndf = pd.read_csv("march.csv")\nprint(df["Amount"].sum())' };

function fakeDb() {
  const log = [];
  return {
    log,
    query: async (sql, params) => {
      log.push({ sql, params });
      if (/^SELECT id, status FROM skill_proposals/.test(sql)) return { rows: [] };
      if (/count\(\*\)/.test(sql)) return { rows: [{ n: 0 }] };
      if (/^\s*INSERT INTO skill_proposals/.test(sql)) return { rows: [{ id: 'p1', status: 'pending', fresh: true }] };
      return { rows: [], rowCount: 0 };
    },
  };
}

describe('capture', () => {
  it('keeps nothing while the switch is off, and makes no query', async () => {
    const db = fakeDb();
    const r = await P.capture({ companyId: CO, userId: ME, result: OK, files: FILES }, { db, isOn: async () => false, describe: async () => 'x' });
    expect(r).toEqual({ kept: false, why: 'off' });
    expect(db.log).toEqual([]);
  });

  it('keeps nothing when no run succeeded, or outside a company', async () => {
    const db = fakeDb();
    const deps = { db, isOn: async () => true, describe: async () => 'x' };
    expect((await P.capture({ companyId: CO, userId: ME, result: { okRuns: 0, runs: 2, program: undefined }, files: FILES }, deps)).why).toBe('no_program');
    expect((await P.capture({ companyId: CO, userId: ME, result: null }, deps)).why).toBe('no_program');
    expect((await P.capture({ userId: ME, result: OK }, deps)).why).toBe('no_company');
    expect(db.log).toEqual([]);
  });

  it('stores only the cleaned program, the model\'s description and the kinds; never the file name or the request', async () => {
    const db = fakeDb();
    let shown = null;
    const r = await P.capture({ companyId: CO, userId: ME, result: { ...OK, summary: 'North sold 5' }, files: FILES },
      { db, isOn: async () => true, describe: async (program) => { shown = program; return 'Adds up an amount column from a CSV file.'; } });
    expect(r).toMatchObject({ kept: true, id: 'p1', repeat: false, mayHoldData: false });
    expect(shown).toContain('input_1.csv');
    const ins = db.log.find((q) => /INSERT INTO skill_proposals/.test(q.sql));
    const all = JSON.stringify(ins.params);
    expect(all).not.toContain('march');
    expect(all).not.toContain('North');
    expect(ins.params[4]).toBe('Adds up an amount column from a CSV file.');
    expect(JSON.parse(ins.params[5])).toEqual(['CSV']);
    expect(JSON.parse(ins.params[6])).toEqual(['Amount']);
  });

  it('keeps the proposal without a description when the description call fails', async () => {
    const db = fakeDb();
    const r = await P.capture({ companyId: CO, userId: ME, result: OK, files: FILES }, { db, isOn: async () => true, describe: async () => { throw new Error('down'); } });
    expect(r.kept).toBe(true);
    expect(db.log.find((q) => /INSERT INTO skill_proposals/.test(q.sql)).params[4]).toBe(null);
  });
});

describe('the description call', () => {
  it('sees only the program, and reads the tool call or plain text', async () => {
    let msgs;
    const d = await P.describe('print(1)', { complete: async (m) => { msgs = m; return { choices: [{ message: { tool_calls: [{ function: { name: 'describe_program', arguments: JSON.stringify({ description: '  Prints a   number. ' }) } }] } }] }; } });
    expect(d).toBe('Prints a number.');
    expect(msgs).toHaveLength(2);
    expect(msgs[1].content).toBe('The program:\n"""\nprint(1)\n"""');
    expect(await P.describe('x', { complete: async () => ({ choices: [{ message: { content: 'y'.repeat(400) } }] }) })).toHaveLength(P.DESC_MAX);
  });
});

describe('approval input', () => {
  const row = { description: 'Adds up a column.' };
  it('takes the edited name and description, or an existing skill', () => {
    expect(P.cleanApproval({ name: ' Monthly  total ' }, row)).toEqual({ name: 'Monthly total', slug: undefined, description: 'Adds up a column.', skillId: null });
    expect(P.cleanApproval({ skillId: CO, description: 'Totals.' }, row)).toMatchObject({ skillId: CO, description: 'Totals.', name: '' });
    expect(() => P.cleanApproval({}, row)).toThrow(expect.objectContaining({ code: 'no_name' }));
    expect(() => P.cleanApproval({ name: 'a' }, { description: '' })).toThrow(expect.objectContaining({ code: 'no_description' }));
    expect(() => P.cleanApproval({ name: 'a', description: 'd'.repeat(301) }, row)).toThrow(expect.objectContaining({ code: 'desc_long' }));
    expect(() => P.cleanApproval({ skillId: 'nope' }, row)).toThrow(expect.objectContaining({ code: 'bad_skill' }));
  });

  it('expires after SKILL_PROPOSAL_DAYS, 30 days unless set', () => {
    expect(P.days({})).toBe(30);
    expect(P.days({ SKILL_PROPOSAL_DAYS: '7' })).toBe(7);
    expect(P.days({ SKILL_PROPOSAL_DAYS: '0' })).toBe(30);
  });
});

describe('an approved program in the analysis loop', () => {
  const okRun = () => ({ ok: true, stdout: '5\n', stderr: '', charts: [], tables: [], timedOut: false, stopped: null });

  it('runs first as a normal counted run, before the model is asked, and then the model answers', async () => {
    const seen = [];
    const jobs = [];
    let reserved = 0;
    const complete = async (messages) => { seen.push(messages.map((m) => ({ ...m }))); return { choices: [{ message: { content: 'The total is 5.' } }] }; };
    const program = 'import pandas as pd\nprint(pd.read_csv("input_1.csv")["Amount"].sum())';
    const r = await A.runAnalysis({
      task: 'total', files: FILES, program, reserve: async () => { reserved++; return true; },
      deps: { complete, run: async (job) => { jobs.push(job); return okRun(); } },
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].code).toBe('import pandas as pd\nprint(pd.read_csv("march.csv")["Amount"].sum())');
    expect(reserved).toBe(1);
    expect(r).toMatchObject({ runs: 1, okRuns: 1, summary: 'The total is 5.' });
    expect(r.program).toBe(jobs[0].code);
    expect(seen).toHaveLength(1);
    expect(seen[0][0].content).toMatch(/APPROVED PROGRAM/);
    expect(seen[0][2].tool_calls[0].id).toBe('approved_1');
    expect(seen[0][3]).toMatchObject({ role: 'tool', tool_call_id: 'approved_1' });
  });

  it('is not used and not mentioned without one', async () => {
    const seen = [];
    const complete = async (messages) => { seen.push(messages); return { choices: [{ message: { content: 'none' } }] }; };
    const r = await A.runAnalysis({ task: 't', files: FILES, deps: { complete, run: async () => okRun() } });
    expect(r.runs).toBe(0);
    expect(r.program).toBeUndefined();
    expect(seen[0][0].content).not.toMatch(/APPROVED PROGRAM/);
  });

  it('the SKILL block says the skill has a program, and that ANALYZE runs it', () => {
    const sk = { name: 'Totals', slug: 'totals', version: 1, instructions: P.INSTRUCTIONS, tools: { analysis: true }, script: { code: 'print(1)', inputs: ['CSV'], columns: ['Amount'], outputs: [] } };
    const on = S.skillBlock(sk, { analysis: true });
    expect(on).toContain('PROGRAM: this skill comes with a program the organization approved. It reads CSV data with the columns "Amount". Set ANALYZE');
    expect(S.skillBlock(sk, { analysis: false })).toMatch(/PROGRAM: .*data analysis is turned off/);
    expect(S.skillBlock({ ...sk, script: null }, { analysis: true })).not.toContain('PROGRAM:');
  });
});

describe('wiring', () => {
  const read = (f) => readFileSync(path.resolve(HERE, '..', f), 'utf8');
  it('the chat route keeps a proposal after a calculation and hands a loaded skill\'s program to it', () => {
    const ai = read('routes/ai.js');
    expect(ai).toContain("require('../skillProposals').capture({ company: req.company, userId, result: _an.result, files: _an.files,");
    expect(ai).toContain('program: _skill && _skill.script ? _skill.script.code : null');
  });

  it('a person\'s proposals go when the account goes and with "wipe all data"', () => {
    const acct = read('accountDeletion.js');
    expect(acct.indexOf("require('./skillProposals').forgetPerson(userId, { db: pool })")).toBeGreaterThan(0);
    expect(acct.indexOf('forgetPerson(')).toBeLessThan(acct.indexOf('DELETE FROM users WHERE id = $1'));
    expect(read('db/conversations.js')).toContain("if (allData === true) await require('../skillProposals').forgetPerson(userId, { db: pool });");
  });

  it('the routes are mounted for company admins and for the provider', () => {
    expect(read('routes/enterprise.js')).toContain("router.use('/skill-proposals', authenticate, require('./skillProposals').companyRoutes({ upsertUser, limited }));");
    expect(read('routes/admin.js')).toContain("router.use('/companies/:id/skill-proposals', require('./skillProposals').providerRoutes({ companies }));");
  });
});
