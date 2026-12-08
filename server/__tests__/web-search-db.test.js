import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('web search settings, against a real database', () => {
  let pool, S, CO, endTurn;
  const saved = {};
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];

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
    S = require('../webSearchSettings');
    CO = (await one("INSERT INTO companies (name, seats) VALUES ('Acme', 10) RETURNING id")).id;
  }, WAIT_MS);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (endTurn) await endTurn();
  });

  it('a company with no row, or an old row, reads as no settings', async () => {
    expect(await S.read(CO)).toEqual({ blocked: [], preferred: [], location: null });
    await pool.query("INSERT INTO company_ai_settings (company_id, models_mode, budget_usd) VALUES ($1, 'auto', 50)", [CO]);
    expect((await one('SELECT web_search FROM company_ai_settings WHERE company_id = $1', [CO])).web_search).toEqual({});
    expect(await S.read(CO)).toEqual({ blocked: [], preferred: [], location: null });
  });

  it('saving keeps the company\'s other AI settings, and the other settings keep it', async () => {
    const r = await S.set(CO, { blocked: ['a-site.com'], preferred: ['c-site.com'], location: { country: 'SA', city: 'Riyadh' } });
    expect(r.changed).toBe(true);
    expect(Number((await one('SELECT budget_usd FROM company_ai_settings WHERE company_id = $1', [CO])).budget_usd)).toBe(50);
    await require('../companyModels').setModels(CO, { mode: 'auto' }, { present: new Set() });
    expect(await S.read(CO)).toEqual({ blocked: ['a-site.com'], preferred: ['c-site.com'], location: { country: 'SA', city: 'Riyadh' } });
    expect((await S.set(CO, { location: null })).webSearch.location).toBeNull();
  });

  it('works for a company that had no AI settings row yet', async () => {
    const other = (await one("INSERT INTO companies (name, seats) VALUES ('Other', 5) RETURNING id")).id;
    await S.set(other, { blocked: ['b-site.org'] });
    expect(await S.read(other)).toEqual({ blocked: ['b-site.org'], preferred: [], location: null });
    expect((await one('SELECT models_mode FROM company_ai_settings WHERE company_id = $1', [other])).models_mode).toBe('auto');
  });
});
