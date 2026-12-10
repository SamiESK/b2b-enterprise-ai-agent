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
      `INSERT INTO company_skill_files (skill_id, version, filename, mime, size, sha256) VALUES ($1, 1, 'late.docx', 'x', 1, 'x')`, [skill.id])).rejects.toThrow(/files of a published skill version/);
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

  it('every member of the organization is offered every published skill', async () => {
    expect((await S.offered(co, member)).map((s) => s.id)).toEqual([skill.id]);
    expect((await S.offered(co, admin)).map((s) => s.id)).toEqual([skill.id]);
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
    expect((await P.listForUser(co))[0]).toMatchObject({ skillId: skill.id, skillName: 'Monthly operations report' });
    await S.archive(co, skill.id, admin);
    expect((await P.listForUser(co))[0]).toMatchObject({ skillId: null, skillName: null });
    expect((await P.update(co, p.id, admin, { skillId: null })).skillId).toBe(null);
  });

  it('the migrations run again on a database that already has skills', async () => {
    await require('../migrations').runMigrations();
    expect((await S.get(co, skill.id)).versions.length).toBe(2);
  }, 120000);

  const accountDeps = { redisClient: null, serviceKey: '', stripeModule: () => ({ stripe: {}, isConfigured: () => false }) };
  const frozen = async (id) => (await pool.query(
    'SELECT version, instructions, created_by, published_at FROM company_skill_versions WHERE skill_id = $1 ORDER BY version', [id])).rows;

  it('deleting the account of the admin who wrote a published version keeps the version and clears only its author', async () => {
    const author = await user(10, 'author@example.com');
    await pool.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'admin')", [co, author]);
    const s = await S.create(co, author, { name: 'Written then left', description: 'When asked', instructions: 'Do it.' });
    await S.putFile(co, s.id, author, { filename: 'board-report.docx', base64: b64(word) });
    await S.publish(co, s.id, author);
    const before = await frozen(s.id);
    expect(before[0].created_by).toBe(author);

    await expect(pool.query('UPDATE company_skill_versions SET created_by = $2 WHERE skill_id = $1 AND version = 1', [s.id, member])).rejects.toThrow(/published skill version cannot be changed/);
    await expect(pool.query("UPDATE company_skill_versions SET created_by = NULL, instructions = 'changed' WHERE skill_id = $1 AND version = 1", [s.id])).rejects.toThrow(/published skill version cannot be changed/);

    await require('../accountDeletion').deleteAccount({ userId: author, sub: uuid(10) }, accountDeps);
    expect(Number((await pool.query('SELECT count(*) AS n FROM users WHERE id = $1', [author])).rows[0].n)).toBe(0);
    expect(await frozen(s.id)).toEqual([{ ...before[0], created_by: null }]);
    expect((await S.load(co, member, { id: s.id })).instructions).toBe('Do it.');
    await expect(pool.query("UPDATE company_skill_versions SET instructions = 'changed' WHERE skill_id = $1 AND version = 1", [s.id])).rejects.toThrow(/published skill version cannot be changed/);
  });

  it('deleting an organization with the account of an admin who wrote a published version deletes both', async () => {
    const C = require('../companies');
    const { company } = await C.createCompany({ name: 'Company C', seats: 5 });
    const author = await user(11, 'author2@example.com');
    await pool.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'admin')", [company.id, author]);
    const s = await S.create(company.id, author, { name: 'Goes with it', description: 'When asked', instructions: 'Do it.' });
    await S.publish(company.id, s.id, author);

    const r = await C.deleteCompany(company.id, { confirmName: 'Company C', deleteUserIds: [author] }, { accountDeps });
    expect(r.refused).toEqual([]);
    expect(r.deleted.map((d) => d.userId)).toEqual([author]);
    expect(Number((await pool.query('SELECT count(*) AS n FROM users WHERE id = $1', [author])).rows[0].n)).toBe(0);
    expect(Number((await pool.query('SELECT count(*) AS n FROM company_skill_versions WHERE skill_id = $1', [s.id])).rows[0].n)).toBe(0);
  });

  it('admins saving at the same time after a publish share one new draft', async () => {
    const s = await S.create(co, admin, { name: 'Two editors', description: 'When asked', instructions: 'First.' });
    await S.putFile(co, s.id, admin, { filename: 'board-report.docx', base64: b64(word) });
    await S.publish(co, s.id, admin);
    let waiting = 0;
    let open;
    const both = new Promise((ok) => { open = ok; });
    const db = {
      query: async (sql, args) => {
        const r = await pool.query(sql, args);
        if (/^SELECT \* FROM company_skill_versions WHERE skill_id = \$1 ORDER BY version DESC LIMIT 1$/.test(sql)) {
          waiting += 1;
          if (waiting === 2) open();
          await both;
        }
        return r;
      },
    };
    const saves = await Promise.allSettled([1, 2].map((n) => S.saveDraft(co, s.id, admin, { description: `Edit ${n}` }, { db })));
    expect(waiting).toBe(2);
    expect(saves.filter((x) => x.status === 'rejected').map((x) => x.reason.message)).toEqual([]);
    const after = await S.get(co, s.id);
    expect(after.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(after.versions[0].description).toMatch(/^Edit [12]$/);
    expect(after.versions[0].files.map((f) => f.filename)).toEqual(['board-report.docx']);
  });

  it('only the first 30 published skills are listed for the model, and every published one can still be used', async () => {
    const { rows } = await pool.query("INSERT INTO companies (name, seats) VALUES ('Company D', 5) RETURNING id");
    const many = rows[0].id;
    const reader = await user(12, 'reader@example.com');
    await pool.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'member')", [many, reader]);
    let last;
    for (let i = 1; i <= S.SHOWN_MAX + 1; i += 1) {
      last = await S.create(many, null, { name: `Skill ${String(i).padStart(2, '0')}`, description: 'When asked', instructions: `Do ${i}.` });
      await S.publish(many, last.id, null);
    }
    const shown = await S.offered(many, reader);
    expect(shown.length).toBe(S.SHOWN_MAX);
    expect(shown.map((x) => x.id)).not.toContain(last.id);
    expect(await S.load(many, reader, { id: last.id })).toMatchObject({ slug: 'skill-31', instructions: 'Do 31.' });
    expect(await S.load(many, reader, { slug: 'skill-31' })).toMatchObject({ id: last.id });
    expect(await S.load(co, member, { id: last.id })).toBe(null);
  });

  it('a file made from a template is rebuilt from the same template once the kept copy is gone', async () => {
    const G = require('../generatedFiles');
    const FT = require('../fileTemplates');
    await require('../companyFeatures').set(co, { skills: true });
    const s = await S.create(co, admin, { name: 'Rebuilt later', description: 'When asked', instructions: 'Fill it.' });
    await S.putFile(co, s.id, admin, { filename: 'board-report.docx', base64: b64(word) });
    await S.publish(co, s.id, admin);
    const loaded = await S.load(co, member, { id: s.id });
    const spec = S.madeSpec({ type: 'docx', template: 'board-report.docx', filename: 'May report', fields: { month: 'May', summary: 'All fine.' } }, loaded);
    expect(spec.skill).toEqual({ id: s.id, version: 1 });
    const body = (f) => FT.unpack(f.buffer).get('word/document.xml').toString('utf8');

    await G.keep(member, spec, { filename: 'May report.docx', mime: 'x', buffer: Buffer.from('kept') });
    await pool.query("UPDATE generated_files SET created_at = NOW() - interval '25 hours' WHERE user_id = $1", [member]);
    const again = await G.fileFor(member, spec);
    expect([again.kept, again.filename]).toEqual([false, 'May report.docx']);
    expect(body(again)).toContain('All fine.');
    expect(body(again)).not.toContain('Summary');

    const elsewhere = await G.fileFor(outsider, spec);
    expect(body(elsewhere)).toContain('Summary');
    const unpublished = await G.fileFor(member, { ...spec, skill: { id: s.id, version: 2 } });
    expect(body(unpublished)).toContain('Summary');
  });

  it('a saved file is rebuilt without the template once the skill is archived, replaced or the switch is off (#219)', async () => {
    const G = require('../generatedFiles');
    const FT = require('../fileTemplates');
    const CF = require('../companyFeatures');
    await CF.set(co, { skills: true });
    const s = await S.create(co, admin, { name: 'Rebuilt only while published', description: 'When asked', instructions: 'Fill it.' });
    await S.putFile(co, s.id, admin, { filename: 'board-report.docx', base64: b64(word) });
    await S.publish(co, s.id, admin);
    const spec = S.madeSpec({ type: 'docx', template: 'board-report.docx', filename: 'June report', fields: { month: 'June', summary: 'All fine.' } }, await S.load(co, member, { id: s.id }));
    const body = async () => FT.unpack((await G.fileFor(member, spec)).buffer).get('word/document.xml').toString('utf8');
    expect(await body()).not.toContain('Summary');

    await CF.set(co, { skills: false });
    expect(await body()).toContain('Summary');
    await CF.set(co, { skills: true });

    await S.archive(co, s.id, admin);
    expect(await body()).toContain('Summary');
    await S.publish(co, s.id, admin, 1);
    expect(await body()).not.toContain('Summary');

    await S.saveDraft(co, s.id, admin, { instructions: 'Fill it again.' });
    await S.publish(co, s.id, admin);
    expect(await body()).toContain('Summary');
  });

  const blobs = async (id) => Number((await pool.query('SELECT count(*) AS n FROM company_skill_blobs WHERE skill_id = $1', [id])).rows[0].n);

  it('a new draft shares the template bytes of the version it copies; they are stored once per file (#129)', async () => {
    const s = await S.create(co, admin, { name: 'Stored once', description: 'When asked', instructions: 'v1' });
    await S.putFile(co, s.id, admin, { filename: 'board-report.docx', base64: b64(word) });
    await S.putFile(co, s.id, admin, { filename: 'copy.docx', base64: b64(word) });
    for (let n = 2; n <= 5; n += 1) {
      await S.publish(co, s.id, admin);
      await S.saveDraft(co, s.id, admin, { instructions: `v${n}` });
    }
    expect(Number((await pool.query('SELECT count(*) AS n FROM company_skill_files WHERE skill_id = $1', [s.id])).rows[0].n)).toBe(10);
    expect(await blobs(s.id)).toBe(1);
    expect((await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'company_skill_files' AND column_name = 'bytes'")).rows).toEqual([]);
    const tpl = await S.templateFor(await S.load(co, member, { id: s.id }), 'copy.docx');
    expect(Buffer.compare(tpl.bytes, Buffer.from(word))).toBe(0);

    const other = await word2();
    await S.putFile(co, s.id, admin, { filename: 'copy.docx', base64: b64(other) });
    expect(await blobs(s.id)).toBe(2);
    await S.removeFile(co, s.id, admin, 'copy.docx');
    expect(await blobs(s.id)).toBe(1);
    await expect(pool.query('DELETE FROM company_skill_blobs WHERE skill_id = $1', [s.id])).rejects.toThrow(/foreign key/);
  });

  async function word2() {
    const docx = require('docx');
    return docx.Packer.toBuffer(new docx.Document({ sections: [{ children: [new docx.Paragraph('{{other}}')] }] }));
  }

  it('after a rollback, the next draft starts from the live version, not the newest (#129)', async () => {
    const s = await S.create(co, admin, { name: 'Rolled back', description: 'When asked', instructions: 'First.' });
    await S.putFile(co, s.id, admin, { filename: 'board-report.docx', base64: b64(word) });
    await S.saveDraft(co, s.id, admin, { output: { template: 'board-report.docx' } });
    await S.publish(co, s.id, admin);
    await S.saveDraft(co, s.id, admin, { instructions: 'Second.' });
    await S.removeFile(co, s.id, admin, 'board-report.docx');
    await S.publish(co, s.id, admin);
    await S.publish(co, s.id, admin, 1);
    const d = await S.saveDraft(co, s.id, admin, { description: 'When asked again' });
    expect(d.versions[0]).toMatchObject({ version: 3, instructions: 'First.', description: 'When asked again', output: { template: 'board-report.docx' } });
    expect(d.versions[0].files.map((f) => f.filename)).toEqual(['board-report.docx']);
  });

  it('an upload that races a publish of the same draft is refused as published, not a server error (#129)', async () => {
    const s = await S.create(co, admin, { name: 'Raced', description: 'When asked', instructions: 'Go.' });
    const db = {
      query: async (sql, args) => {
        if (/INSERT INTO company_skill_files/.test(sql)) await pool.query('UPDATE company_skill_versions SET published_at = NOW() WHERE skill_id = $1 AND published_at IS NULL', [s.id]);
        return pool.query(sql, args);
      },
    };
    await expect(S.putFile(co, s.id, admin, { filename: 'board-report.docx', base64: b64(word) }, { db })).rejects.toMatchObject({ status: 409, code: 'published' });
    const late = await S.create(co, admin, { name: 'Raced removal', description: 'When asked', instructions: 'Go.' });
    await S.putFile(co, late.id, admin, { filename: 'board-report.docx', base64: b64(word) });
    const db2 = {
      query: async (sql, args) => {
        if (/^DELETE FROM company_skill_files/.test(sql)) await pool.query('UPDATE company_skill_versions SET published_at = NOW() WHERE skill_id = $1 AND published_at IS NULL', [late.id]);
        return pool.query(sql, args);
      },
    };
    await expect(S.removeFile(co, late.id, admin, 'board-report.docx', { db: db2 })).rejects.toMatchObject({ status: 409, code: 'published' });
  });

  it('a database made before templates were stored once moves its bytes over when the migrations run (#129)', async () => {
    const s = await S.create(co, admin, { name: 'Moved over', description: 'When asked', instructions: 'Go.' });
    const sha = require('crypto').createHash('sha256').update(Buffer.from('old bytes')).digest('hex');
    await pool.query('ALTER TABLE company_skill_files DROP CONSTRAINT company_skill_files_blob_fkey');
    await pool.query('ALTER TABLE company_skill_files ADD COLUMN bytes BYTEA');
    await pool.query(
      `INSERT INTO company_skill_files (skill_id, version, filename, mime, size, sha256, bytes) VALUES ($1, 1, 'old.docx', 'x', 9, $2, $3)`,
      [s.id, sha, Buffer.from('old bytes')]);
    await require('../migrations').runMigrations();
    expect((await pool.query('SELECT bytes FROM company_skill_blobs WHERE skill_id = $1 AND sha256 = $2', [s.id, sha])).rows[0].bytes.toString()).toBe('old bytes');
    expect((await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'company_skill_files' AND column_name = 'bytes'")).rows).toEqual([]);
    expect((await pool.query("SELECT 1 FROM pg_constraint WHERE conname = 'company_skill_files_blob_fkey'")).rows.length).toBe(1);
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
