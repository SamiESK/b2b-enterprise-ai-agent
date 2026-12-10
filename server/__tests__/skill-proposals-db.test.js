import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('skill proposals, against a real database', () => {
  let pool, P, S, A, endTurn;
  const saved = {};
  let co, other, admin, member, second;
  const uuid = (k) => `00000000-0000-4000-9000-${String(k).padStart(12, '0')}`;
  const REQUEST = 'What did Dana Whitfield sell in March for the Lakeside account?';
  const FILES = [{ name: 'Lakeside March.csv', text: 'Rep,Region,Amount\nDana Whitfield,North,48213\n' }];
  const PROGRAM = 'import pandas as pd\n# Dana\ndf = pd.read_csv("Lakeside March.csv")\nprint(df.groupby("Region")["Amount"].sum())';
  const ok = (program = PROGRAM) => ({ okRuns: 1, runs: 1, program, summary: 'North: 48213', stdout: '48213' });
  const on = async () => true;
  const describeIt = async () => 'Adds up an amount column by region from a CSV file.';

  async function user(k, email) {
    const { rows } = await pool.query('INSERT INTO users (supabase_id, email, name) VALUES ($1, $2, $3) RETURNING id', [uuid(k), email, email.split('@')[0]]);
    return rows[0].id;
  }
  const keep = (who, result, files = FILES, company = co) => P.capture({ companyId: company, userId: who, result, files }, { isOn: on, describe: describeIt });

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await require('../migrations').runMigrations();
    await require('../migrations').runMigrations();
    P = require('../skillProposals');
    S = require('../companySkills');
    A = require('../agent/analysisLoop');
    const c = await pool.query("INSERT INTO companies (name, seats) VALUES ('Company A', 10), ('Company B', 5) RETURNING id");
    [co, other] = c.rows.map((r) => r.id);
    admin = await user(1, 'admin@example.com');
    member = await user(2, 'member@example.com');
    second = await user(3, 'second@example.com');
    await pool.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')", [co, admin, member, second]);
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  let first;

  it('keeps nothing while the switch is off (the real switch, off unless set)', async () => {
    const r = await P.capture({ companyId: co, userId: member, result: ok(), files: FILES }, { describe: describeIt });
    expect(r).toEqual({ kept: false, why: 'off' });
    expect((await pool.query('SELECT count(*)::int AS n FROM skill_proposals')).rows[0].n).toBe(0);
  });

  it('keeps a successful program without the request, the answer, the data or the file name', async () => {
    require('../companyFeatures').bust();
    await require('../companyFeatures').set(co, { skillProposals: true });
    const r = await P.capture({ companyId: co, userId: member, result: ok(), files: FILES }, { describe: describeIt });
    expect(r).toMatchObject({ kept: true, repeat: false, step: P.NOTICE_STEP });
    first = r.id;
    expect(await r.described).toBe('Adds up an amount column by region from a CSV file.');
    const { rows } = await pool.query('SELECT * FROM skill_proposals');
    const all = JSON.stringify(rows);
    for (const bit of [REQUEST, 'Dana', 'Whitfield', 'Lakeside', '48213', 'North']) expect(all, bit).not.toContain(bit);
    expect(rows[0]).toMatchObject({ status: 'pending', kind: 'analysis', inputs: ['CSV'], columns: ['Region', 'Amount'], outputs: ['printed results'] });
    expect(rows[0].program).toBe('import pandas as pd\nvar_1 = pd.read_csv("input_1.csv")\nprint(var_1.groupby("Region")["Amount"].sum())');
    expect((await keep(member, { okRuns: 0, runs: 3, program: undefined })).kept).toBe(false);
  });

  it('counts the same program again as a repeat, by anyone, and a different one as a new proposal', async () => {
    const again = await keep(member, ok(`${PROGRAM.replace('Lakeside March.csv', 'April.csv')}\n\n# again`), [{ name: 'April.csv', text: 'Region,Amount\n' }]);
    expect(again).toMatchObject({ kept: true, id: first, repeat: true });
    expect((await keep(second, ok())).id).toBe(first);
    const named = await keep(member, ok(`${PROGRAM}\nwho = "dana.whitfield@example.com"`));
    expect(named).toMatchObject({ kept: true, repeat: false, values: 1 });
    expect(await keep(member, ok(`${PROGRAM}\namounts = [48, 21, 30, 17, 52, 44, 39, 61, 28, 35, 19, 57]`))).toMatchObject({ kept: false, why: 'may_hold_data', reasons: ['long_list'] });
    const { proposals, pending, total, notKept } = await P.list(co);
    expect([pending, total]).toEqual([2, 2]);
    expect(notKept).toMatchObject({ count: 1 });
    expect(proposals.find((p) => p.id === first)).toMatchObject({ seen: 3, people: 2, description: 'Adds up an amount column by region from a CSV file.' });
    expect(proposals[0]).not.toHaveProperty('mayHoldData');
    const all = JSON.stringify((await pool.query('SELECT * FROM skill_proposals')).rows);
    for (const bit of ['dana', 'example.com', '48213']) expect(all, bit).not.toContain(bit);
    expect(proposals[0]).not.toHaveProperty('program');
    expect((await P.get(co, first)).program).toContain('input_1.csv');
    await expect(P.get(other, first)).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  let skill;

  it('approve makes a published skill whose version carries the program', async () => {
    await expect(P.approve(co, first, admin, { description: 'd' })).rejects.toMatchObject({ code: 'no_name' });
    await expect(P.approve(co, first, admin, { name: 'Totals by region' })).rejects.toMatchObject({ code: 'no_description' });
    const out = await P.approve(co, first, admin, { name: 'Totals by region', description: 'Totals of an amount column by region.' });
    skill = out.skill;
    expect(skill).toMatchObject({ slug: 'totals-by-region', status: 'published', publishedVersion: 1 });
    expect(skill.versions[0]).toMatchObject({ description: 'Totals of an amount column by region.', instructions: P.INSTRUCTIONS, tools: { analysis: true } });
    expect(out.proposal).toMatchObject({ status: 'approved', skillId: skill.id, skillVersion: 1, description: '' });
    const row = (await pool.query('SELECT program, columns FROM skill_proposals WHERE id = $1', [first])).rows[0];
    expect(row).toEqual({ program: null, columns: [] });
    await expect(P.approve(co, first, admin, { name: 'x', description: 'd' })).rejects.toMatchObject({ code: 'not_pending', status: 409 });
    const late = await keep(member, ok());
    expect(late).toEqual({ kept: false, why: 'approved', id: first });
    await expect(pool.query('UPDATE company_skill_scripts SET script = $1', ['print(2)'])).rejects.toThrow(/cannot be changed/);
  });

  it('the approved skill is offered, its SKILL block names the program, and the program runs through the sandbox client', async () => {
    const offered = await S.offered(co, member);
    expect(offered.map((s) => s.slug)).toEqual(['totals-by-region']);
    const loaded = await S.load(co, member, { slug: 'totals-by-region' });
    expect(loaded.script).toMatchObject({ inputs: ['CSV'], columns: ['Region', 'Amount'] });
    expect(S.skillBlock(loaded, { analysis: true })).toContain('It reads CSV data. Set ANALYZE');
    const jobs = [];
    const r = await A.runAnalysis({
      task: 'totals', files: [{ name: 'May.csv', text: 'Region,Amount\nWest,1\n' }], program: loaded.script.code,
      deps: { complete: async () => ({ choices: [{ message: { content: 'done' } }] }), run: async (job, opts) => { jobs.push({ job, opts }); return { ok: true, stdout: '1', stderr: '', charts: [], tables: [], timedOut: false, stopped: null }; } },
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].job.code).toContain('pd.read_csv("May.csv")');
    expect(jobs[0].job.files.map((f) => f.name)).toEqual(['May.csv']);
    expect(jobs[0].opts.timeoutMs).toBe(require('../sandboxClient').LIMITS.RUN_TIMEOUT_MS);
    expect(r.okRuns).toBe(1);
  });

  it('approve into an existing skill adds a new published version and keeps its instructions', async () => {
    const p = await keep(member, ok('import pandas as pd\nprint(pd.read_csv("x.csv")["Amount"].mean())'), [{ name: 'x.csv', text: 'Amount\n1\n' }]);
    const out = await P.approve(co, p.id, admin, { skillId: skill.id, description: 'Totals of an amount column by region.' });
    expect(out.skill).toMatchObject({ id: skill.id, publishedVersion: 2 });
    expect(out.skill.versions[0].instructions).toBe(P.INSTRUCTIONS);
    const loaded = await S.load(co, member, { id: skill.id });
    expect(loaded.script.code).toContain('.mean()');
    const draft = await S.saveDraft(co, skill.id, admin, { instructions: `${P.INSTRUCTIONS}\n\nRound to whole numbers.` });
    expect(draft.latestVersion).toBe(3);
    expect((await pool.query('SELECT script FROM company_skill_scripts WHERE skill_id = $1 AND version = 3', [skill.id])).rows[0].script).toContain('.mean()');
    const otherSkill = await S.create(other, null, { name: 'Elsewhere', description: 'd', instructions: 'i' });
    const q = await keep(member, ok('print(3)'), []);
    await expect(P.approve(co, q.id, admin, { skillId: otherSkill.id, description: 'd' })).rejects.toMatchObject({ code: 'bad_skill' });
  });

  it('approve never publishes another admin\'s open draft, nor an archived or rolled-back skill\'s unreviewed versions', async () => {
    const p = await keep(member, ok('import pandas as pd\nprint(pd.read_csv("y.csv")["Amount"].max())'), [{ name: 'y.csv', text: 'Amount\n1\n' }]);
    const body = { skillId: skill.id, description: 'Largest amount.' };
    await expect(P.approve(co, p.id, second, body)).rejects.toMatchObject({ code: 'draft_open', status: 409 });
    let cur = await S.get(co, skill.id);
    expect(cur).toMatchObject({ publishedVersion: 2, latestVersion: 3 });
    expect(cur.versions[0]).toMatchObject({ version: 3, publishedAt: null, instructions: `${P.INSTRUCTIONS}\n\nRound to whole numbers.` });
    expect((await pool.query('SELECT created_by FROM company_skill_versions WHERE skill_id = $1 AND version = 3', [skill.id])).rows[0].created_by).toBe(admin);
    expect((await P.get(co, p.id)).status).toBe('pending');

    await S.publish(co, skill.id, admin, 3);
    await S.archive(co, skill.id, admin);
    await expect(P.approve(co, p.id, second, body)).rejects.toMatchObject({ code: 'archived_skill', status: 409 });
    expect((await S.get(co, skill.id)).status).toBe('archived');

    await S.publish(co, skill.id, admin, 2);
    const out = await P.approve(co, p.id, second, body);
    expect(out).toMatchObject({ created: false, renamed: false, version: 4 });
    expect(out.skill).toMatchObject({ status: 'published', publishedVersion: 4 });
    expect(out.skill.versions[0].instructions).toBe(P.INSTRUCTIONS);
    expect(out.skill.versions[0].description).toBe('Largest amount.');
    const v4 = (await pool.query('SELECT created_by FROM company_skill_versions WHERE skill_id = $1 AND version = 4', [skill.id])).rows[0];
    expect(v4.created_by).toBe(second);
    expect((await S.load(co, member, { id: skill.id })).script.code).toContain('.max()');
  });

  it('reject keeps only a tombstone, and the same program is not proposed again; remove clears it', async () => {
    const q = await keep(member, ok('print(3)'), []);
    const t = await P.reject(co, q.id, admin);
    expect(t).toMatchObject({ status: 'rejected', description: '', seen: 0 });
    const row = (await pool.query('SELECT program, description FROM skill_proposals WHERE id = $1', [q.id])).rows[0];
    expect(row).toEqual({ program: null, description: null });
    expect(await keep(member, ok('print(3)'), [])).toEqual({ kept: false, why: 'rejected', id: q.id });
    await expect(P.reject(co, q.id, admin)).rejects.toMatchObject({ code: 'not_pending' });
    await P.remove(co, q.id);
    expect((await keep(member, ok('print(3)'), [])).kept).toBe(true);
  });

  it('a program the table cannot hold is not kept and gives no step', async () => {
    const long = `print(1)\n${'x = 1\n'.repeat(3400)}`;
    await expect(keep(member, ok(long), [])).rejects.toThrow();
    expect((await pool.query('SELECT count(*)::int AS n FROM skill_proposals WHERE char_length(program) > 20000')).rows[0].n).toBe(0);
  });

  it('pending proposals expire after the set number of days; decided ones stay', async () => {
    const q = await keep(member, ok('print(4)'), []);
    await pool.query("UPDATE skill_proposals SET last_seen = NOW() - interval '8 days' WHERE status <> 'rejected' AND company_id = $1", [co]);
    expect(await P.sweep({ env: { SKILL_PROPOSAL_DAYS: '10' } })).toBe(0);
    const before = (await pool.query("SELECT count(*)::int AS n FROM skill_proposals WHERE status = 'pending'")).rows[0].n;
    expect(await P.sweep({ env: { SKILL_PROPOSAL_DAYS: '7' } })).toBe(before);
    expect((await pool.query('SELECT 1 FROM skill_proposals WHERE id = $1', [q.id])).rows).toEqual([]);
    expect((await pool.query("SELECT count(*)::int AS n FROM skill_proposals WHERE status = 'approved'")).rows[0].n).toBe(3);
  });

  it('an approve and a reject at the same time: one wins, the other is refused', async () => {
    const q = await keep(member, ok('print(8)'), []);
    const [a, r] = await Promise.allSettled([
      P.approve(co, q.id, admin, { name: 'Prints eight', description: 'Prints a number.' }),
      P.reject(co, q.id, second),
    ]);
    expect([a.status, r.status].sort()).toEqual(['fulfilled', 'rejected']);
    const lost = a.status === 'rejected' ? a : r;
    expect(lost.reason).toMatchObject({ code: 'not_pending', status: 409 });
    const status = (await P.get(co, q.id)).status;
    expect(status).toBe(a.status === 'fulfilled' ? 'approved' : 'rejected');
  });

  it('wipe all data and account deletion remove the person\'s proposals; shared ones stay for the others', async () => {
    const mine = await keep(member, ok('print(5)'), []);
    const shared = await keep(member, ok('print(6)'), []);
    await keep(second, ok('print(6)'), []);
    await require('../db/conversations').clearConversations(member, { allData: true });
    expect((await pool.query('SELECT 1 FROM skill_proposals WHERE id = $1', [mine.id])).rows).toEqual([]);
    expect((await P.get(co, shared.id))).toMatchObject({ seen: 1, people: 1 });
    await keep(member, ok('print(7)'), []);
    await require('../accountDeletion').deleteAccount({ userId: member, sub: uuid(2) }, { redisClient: null, authUrl: '', serviceKey: '', fetchImpl: async () => ({ ok: true, status: 200 }) });
    expect((await pool.query('SELECT count(*)::int AS n FROM skill_proposal_sightings WHERE user_id = $1', [member])).rows[0].n).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM skill_proposals WHERE status = 'pending' AND program = 'print(7)'")).rows[0].n).toBe(0);
    expect((await P.get(co, shared.id)).people).toBe(1);
  });

  it('deleting the company removes its proposals, its skills and their programs', async () => {
    await pool.query('DELETE FROM companies WHERE id = $1', [co]);
    for (const t of ['skill_proposals', 'company_skill_scripts', 'skill_proposal_skips']) {
      expect((await pool.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n, t).toBe(0);
    }
  });
});
