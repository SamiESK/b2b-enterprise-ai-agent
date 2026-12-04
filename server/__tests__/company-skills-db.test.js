import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('company skills, against a real database', () => {
  let pool, S, P, endTurn, word, macro;
  const saved = {};
  let co, other, admin, member, outsider;
  const uuid = (k) => `00000000-0000-4000-9000-${String(k).padStart(12, '0')}`;
  const b64 = (b) => Buffer.from(b).toString('base64');

  async function user(k, email) {
    const { rows } = await pool.query('INSERT INTO users (supabase_id, email, name) VALUES ($1, $2, $3) RETURNING id', [uuid(k), email, email.split('@')[0]]);
    return rows[0].id;
  }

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
    S = require('../companySkills');
    P = require('../companyPrompts');
    const c = await pool.query("INSERT INTO companies (name, seats) VALUES ('Company A', 10), ('Company B', 5) RETURNING id");
    [co, other] = c.rows.map((r) => r.id);
    admin = await user(1, 'admin@example.com');
    member = await user(2, 'member@example.com');
    outsider = await user(3, 'outsider@example.com');
    await pool.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($4, $5, 'member')", [co, admin, member, other, outsider]);
    const docx = require('docx');
    word = await docx.Packer.toBuffer(new docx.Document({ sections: [{ children: [new docx.Paragraph('{{month}}'), new docx.Paragraph('{{summary}}')] }] }));
    const JSZip = require('jszip');
    const z = await JSZip.loadAsync(word);
    z.file('word/vbaProject.bin', 'vba');
    macro = await z.generateAsync({ type: 'nodebuffer' });
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  let skill;

  it('creates a skill as a first draft, adds a checked template, and publishes it', async () => {
    skill = await S.create(co, admin, { name: 'Monthly operations report', description: 'The monthly report for the board', instructions: 'Fill the template.' });
    expect(skill).toMatchObject({ slug: 'monthly-operations-report', status: 'draft', publishedVersion: null, latestVersion: 1 });
    await expect(S.create(co, admin, { name: 'Monthly operations report' })).rejects.toMatchObject({ code: 'slug_taken', status: 409 });
    expect((await S.create(other, null, { name: 'Monthly operations report' })).slug).toBe('monthly-operations-report');

    await expect(S.putFile(co, skill.id, admin, { filename: 'bad.docx', base64: b64(macro) })).rejects.toMatchObject({ code: 'template_refused', reason: 'macros' });
    const up = await S.putFile(co, skill.id, admin, { filename: 'board-report.docx', base64: b64(word) });
    expect(up).toMatchObject({ version: 1, file: { filename: 'board-report.docx', markers: ['month', 'summary'] } });
    await expect(S.saveDraft(co, skill.id, admin, { output: { template: 'missing.docx' } })).rejects.toMatchObject({ code: 'no_template' });
    await S.saveDraft(co, skill.id, admin, { output: { template: 'board-report.docx', filename: 'Operations report' } });

    expect(await S.offered(co, member)).toEqual([]);
    skill = await S.publish(co, skill.id, admin);
    expect(skill).toMatchObject({ status: 'published', publishedVersion: 1 });
    expect((await S.offered(co, member)).map((s) => [s.slug, s.version])).toEqual([['monthly-operations-report', 1]]);

    const loaded = await S.load(co, member, { slug: 'monthly-operations-report' });
    expect(loaded).toMatchObject({ version: 1, instructions: 'Fill the template.', output: { type: 'docx', template: 'board-report.docx' } });
    const tpl = await S.templateFor(loaded, 'BOARD-REPORT.docx');
    expect(Buffer.compare(tpl.bytes, Buffer.from(word))).toBe(0);
    expect(await S.templateFor(loaded, 'other.docx')).toBe(null);
  });

  it('a published version and its files cannot be changed, even straight in the database', async () => {
    await expect(pool.query("UPDATE company_skill_versions SET instructions = 'changed' WHERE skill_id = $1 AND version = 1", [skill.id])).rejects.toThrow(/published skill version cannot be changed/);
    await expect(pool.query('DELETE FROM company_skill_versions WHERE skill_id = $1 AND version = 1', [skill.id])).rejects.toThrow(/cannot be changed/);
    await expect(pool.query("UPDATE company_skill_files SET filename = 'x.docx' WHERE skill_id = $1 AND version = 1", [skill.id])).rejects.toThrow(/files of a published skill version/);
    await expect(pool.query(
      `INSERT INTO company_skill_files (skill_id, version, filename, mime, size, sha256, bytes) VALUES ($1, 1, 'late.docx', 'x', 1, 'x', '\\x00')`, [skill.id])).rejects.toThrow(/files of a published skill version/);
  });

  it('an edit makes a new draft with the files; publishing an older version rolls back', async () => {
    const d = await S.saveDraft(co, skill.id, admin, { instructions: 'Fill the template, then list the risks.' });
    expect(d.latestVersion).toBe(2);
    expect(d.versions[0]).toMatchObject({ version: 2, publishedAt: null, instructions: 'Fill the template, then list the risks.' });
    expect(d.versions[0].files.map((f) => f.filename)).toEqual(['board-report.docx']);
    expect(d.versions[1]).toMatchObject({ version: 1, instructions: 'Fill the template.' });
    expect((await S.load(co, member, { id: skill.id })).version).toBe(1);

    await S.publish(co, skill.id, admin);
    expect((await S.load(co, member, { id: skill.id })).instructions).toBe('Fill the template, then list the risks.');
    await S.publish(co, skill.id, admin, 1);
    expect((await S.load(co, member, { id: skill.id })).version).toBe(1);
    await expect(S.publish(co, skill.id, admin, 9)).rejects.toMatchObject({ code: 'no_version' });
  });

  it('an archived skill is not offered; publishing brings it back', async () => {
    await S.archive(co, skill.id, admin);
    expect(await S.offered(co, member)).toEqual([]);
    expect(await S.load(co, member, { id: skill.id })).toBe(null);
    await S.publish(co, skill.id, admin, 2);
    expect((await S.offered(co, member)).length).toBe(1);
  });

  it('a skill for named people is offered to them only', async () => {
    await expect(S.update(co, skill.id, admin, { audience: { users: [outsider] } })).rejects.toMatchObject({ code: 'not_members' });
    await S.update(co, skill.id, admin, { audience: { users: [admin] } });
    expect(await S.offered(co, member)).toEqual([]);
    expect((await S.offered(co, admin)).length).toBe(1);
    await S.update(co, skill.id, admin, { audience: { all: true } });
  });

  it('one organization never reaches another\'s skills', async () => {
    await expect(S.get(other, skill.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(S.publish(other, skill.id, null)).rejects.toMatchObject({ code: 'not_found' });
    await expect(S.putFile(other, skill.id, null, { filename: 'a.docx', base64: b64(word) })).rejects.toMatchObject({ code: 'not_found' });
    expect(await S.offered(other, outsider)).toEqual([]);
    expect(await S.load(other, outsider, { id: skill.id })).toBe(null);
  });

  it('a library prompt links to a skill of the same organization only, shown while it is published', async () => {
    const otherSkill = (await S.list(other))[0];
    await expect(P.add(co, admin, { title: 'Report', prompt: 'Write it', skillId: otherSkill.id })).rejects.toMatchObject({ code: 'bad_skill' });
    const p = await P.add(co, admin, { title: 'Report', prompt: 'Write it', skillId: skill.id });
    expect(p.skillId).toBe(skill.id);
    expect((await P.listForUser(co, member))[0]).toMatchObject({ skillId: skill.id, skillName: 'Monthly operations report' });
    await S.archive(co, skill.id, admin);
    expect((await P.listForUser(co, member))[0]).toMatchObject({ skillId: null, skillName: null });
    expect((await P.update(co, p.id, admin, { skillId: null })).skillId).toBe(null);
  });

  it('the migrations run again on a database that already has skills', async () => {
    await require('../migrations').runMigrations();
    expect((await S.get(co, skill.id)).versions.length).toBe(2);
  }, 120000);

  it('skills, their published versions and files go with their organization', async () => {
    await pool.query('DELETE FROM companies WHERE id = $1', [co]);
    for (const t of ['company_skills', 'company_prompts']) {
      expect(Number((await pool.query(`SELECT count(*) AS n FROM ${t} WHERE company_id = $1`, [co])).rows[0].n)).toBe(0);
    }
    expect(Number((await pool.query('SELECT count(*) AS n FROM company_skill_versions WHERE skill_id = $1', [skill.id])).rows[0].n)).toBe(0);
    expect(Number((await pool.query('SELECT count(*) AS n FROM company_skill_files WHERE skill_id = $1', [skill.id])).rows[0].n)).toBe(0);
  });
});
