import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');
const { png, jpeg } = require('./fixtures/brandKitDb');

describe.skipIf(!URL_)('the brand kit, against a real database', () => {
  let pool, K, endTurn;
  const saved = {};
  let co, other, admin;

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
    K = require('../companyBrandKit');
    const c = await pool.query("INSERT INTO companies (name, seats) VALUES ('Northfield Supplies', 10), ('Harbour Freight Lines', 5) RETURNING id");
    [co, other] = c.rows.map((r) => r.id);
    const u = await pool.query("INSERT INTO users (supabase_id, email, name) VALUES ('00000000-0000-4000-9000-000000000001', 'admin@example.com', 'admin') RETURNING id");
    admin = u.rows[0].id;
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  it('the migrations run again on a database that already has a kit, and keep it', async () => {
    await K.set(co, { primary: '#1A4F8B' }, { by: admin });
    await require('../migrations').runMigrations();
    expect((await K.get(co)).primary).toBe('#1A4F8B');
    await K.remove(co);
  }, 120000);

  it('sets a kit field by field, stores the logo bytes, and gives the builders what is on', async () => {
    expect(await K.get(co)).toBeNull();
    await K.set(co, { primary: '#1a4f8b', headingFont: 'georgia' }, { by: admin });
    const kit = await K.set(co, { accent: '#B8451F', bodyFont: 'Verdana', footer: 'Northfield Supplies, internal', logoOnEverySlide: true }, { by: admin });
    expect(kit).toMatchObject({ enabled: true, primary: '#1A4F8B', accent: '#B8451F', headingFont: 'Georgia', bodyFont: 'Verdana', footer: 'Northfield Supplies, internal', logoOnEverySlide: true, logo: null });
    expect(kit.updatedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    const file = png(240, 80);
    const withLogo = await K.setLogo(co, file, { by: admin });
    expect(withLogo.logo).toMatchObject({ type: 'image/png', bytes: file.length, width: 240, height: 80 });
    expect(withLogo.primary).toBe('#1A4F8B');
    const forFiles = await K.forFiles(co);
    expect(forFiles).toMatchObject({ primary: '1A4F8B', accent: 'B8451F', headingFont: 'Georgia', headingFamily: 'serif', bodyFont: 'Verdana', bodyFamily: 'sans', footer: 'Northfield Supplies, internal', logoOnEverySlide: true });
    expect(Buffer.isBuffer(forFiles.logo.buffer)).toBe(true);
    expect(forFiles.logo.buffer.equals(file)).toBe(true);
    const j = jpeg(200, 64);
    expect((await K.setLogo(co, j)).logo).toMatchObject({ type: 'image/jpeg', width: 200, height: 64, bytes: j.length });
    const row = (await pool.query('SELECT updated_by FROM company_brand_kits WHERE company_id = $1', [co])).rows[0];
    expect(row.updated_by).toBeNull();
  });

  it('off hides it from the builders and keeps it; on brings it back', async () => {
    await K.set(co, { enabled: false });
    expect(await K.forFiles(co)).toBeNull();
    expect((await K.get(co))).toMatchObject({ enabled: false, primary: '#1A4F8B' });
    await K.set(co, { enabled: true });
    expect((await K.forFiles(co)).primary).toBe('1A4F8B');
  });

  it('one company never sees another company\'s kit', async () => {
    expect(await K.get(other)).toBeNull();
    expect(await K.forFiles(other)).toBeNull();
    await K.set(other, { primary: '#5B2A86' });
    expect((await K.forFiles(other))).toMatchObject({ primary: '5B2A86', logo: null, footer: '' });
    expect((await K.forFiles(co)).primary).toBe('1A4F8B');
    await K.remove(other);
    expect(await K.get(other)).toBeNull();
    expect((await K.get(co)).logo).not.toBeNull();
  });

  it('the table itself refuses what the checks refuse', async () => {
    await expect(pool.query("UPDATE company_brand_kits SET primary_color = 'blue' WHERE company_id = $1", [co])).rejects.toThrow(/check/i);
    await expect(pool.query('UPDATE company_brand_kits SET footer_text = $2 WHERE company_id = $1', [co, 'x'.repeat(101)])).rejects.toThrow(/check/i);
    await expect(pool.query("UPDATE company_brand_kits SET logo_mime = 'image/svg+xml' WHERE company_id = $1", [co])).rejects.toThrow(/check/i);
    await expect(pool.query('UPDATE company_brand_kits SET logo = $2 WHERE company_id = $1', [co, Buffer.alloc(1048577)])).rejects.toThrow(/check/i);
  });

  it('deleting the person who set it keeps the kit; deleting the company removes it', async () => {
    await K.set(co, { footer: 'Northfield Supplies' }, { by: admin });
    await pool.query('DELETE FROM users WHERE id = $1', [admin]);
    expect((await K.get(co)).footer).toBe('Northfield Supplies');
    await pool.query('DELETE FROM companies WHERE id = $1', [co]);
    expect((await pool.query('SELECT count(*)::int AS n FROM company_brand_kits')).rows[0].n).toBe(0);
  });
});
