import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';


const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('made files kept a day, against a real database', () => {
  let pool, F, endTurn;
  const saved = {};
  let seq = 0;
  async function user(email) {
    seq += 1;
    const { rows } = await pool.query(
      "INSERT INTO users (supabase_id, email, name, plan) VALUES ($1, $2, $3, 'free') RETURNING id",
      [`00000000-0000-4000-9000-${String(seq).padStart(12, '0')}`, email, email.split('@')[0]]);
    return rows[0].id;
  }
  const SPEC = { type: 'pdf', filename: 'Trip.pdf', title: 'Trip', sections: [{ heading: 'Photos', body: 'Lisbon', image: { index: 0 } }] };
  const SAME_SPEC_OTHER_ORDER = { title: 'Trip', sections: [{ image: { index: 0 }, body: 'Lisbon', heading: 'Photos' }], filename: 'Trip.pdf', type: 'pdf' };
  const PHOTO_PDF = Buffer.concat([Buffer.from('%PDF-1.4 with a photo '), Buffer.alloc(3 * 1024 * 1024, 7)]);

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const { STATEMENTS } = require('../migrations');
    const wanted = (s) => /CREATE TABLE IF NOT EXISTS users \(/.test(s) || /ALTER TABLE users ADD COLUMN IF NOT EXISTS plan /.test(s) || /\bgenerated_files\b/.test(s);
    for (const s of STATEMENTS.filter(wanted)) await pool.query(s);
    F = require('../generatedFiles');
  }, WAIT_MS + 60000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  it('kept, then found by its spec in any key order: the very bytes, photo and all', async () => {
    const me = await user('me@x.com');
    expect(await F.keep(me, SPEC, { filename: 'Trip.pdf', mime: 'application/pdf', buffer: PHOTO_PDF })).toBe(true);
    const f = await F.find(me, SAME_SPEC_OTHER_ORDER);
    expect([f.filename, f.mime, f.buffer.equals(PHOTO_PDF)]).toEqual(['Trip.pdf', 'application/pdf', true]);
    const viaFor = await F.fileFor(me, SPEC, { generate: async () => { throw new Error('should not rebuild'); } });
    expect(viaFor.kept).toBe(true);
    expect(viaFor.buffer.length).toBe(PHOTO_PDF.length);
  });

  it('only by its owner', async () => {
    const owner = await user('owner@x.com');
    const other = await user('other@x.com');
    await F.keep(owner, { type: 'csv', filename: 'a.csv', headers: ['x'], rows: [] }, { filename: 'a.csv', mime: 'text/csv', buffer: Buffer.from('x\n') });
    expect(await F.find(other, { type: 'csv', filename: 'a.csv', headers: ['x'], rows: [] })).toBe(null);
  });

  it('a picture is fetched by its id, only by its owner, and is gone a day later', async () => {
    const owner = await user('pic-owner@x.com');
    const other = await user('pic-other@x.com');
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const kept = await F.keepPicture(owner, { name: 'by_region.png', mime: 'image/png', buffer: png });
    expect([kept.name, kept.mime, kept.size]).toEqual(['by_region.png', 'image/png', png.length]);
    const mine = await F.fetchOwn(owner, kept.id);
    expect([mine.filename, mine.mime, mine.buffer.equals(png)]).toEqual(['by_region.png', 'image/png', true]);
    expect(await F.fetchOwn(other, kept.id)).toBe(null);
    expect(await F.fetchOwn(owner, 'not-an-id')).toBe(null);
    await pool.query("UPDATE generated_files SET created_at = NOW() - interval '25 hours' WHERE id = $1", [kept.id]);
    expect(await F.fetchOwn(owner, kept.id)).toBe(null);
  });

  it('made twice: the newer one', async () => {
    const me = await user('twice@x.com');
    const spec = { type: 'md', filename: 'n.md', content: '# N' };
    await F.keep(me, spec, { filename: 'n.md', mime: 'text/markdown', buffer: Buffer.from('old') });
    await new Promise((ok) => setTimeout(ok, 15));
    await F.keep(me, spec, { filename: 'n.md', mime: 'text/markdown', buffer: Buffer.from('new') });
    expect((await F.find(me, spec)).buffer.toString()).toBe('new');
  });

  it('nothing kept: the spec is rebuilt, as before', async () => {
    const me = await user('rebuild@x.com');
    const f = await F.fileFor(me, { type: 'md', filename: 'r', content: '# Rebuilt' });
    expect([f.kept, f.filename, f.buffer.toString()]).toEqual([false, 'r.md', '# Rebuilt\n']);
  });

  it('a day later it is gone; clearing their chats takes them all', async () => {
    const me = await user('old@x.com');
    const spec = { type: 'md', filename: 'o.md', content: 'x' };
    await F.keep(me, spec, { filename: 'o.md', mime: 'text/markdown', buffer: Buffer.from('x') });
    await pool.query("UPDATE generated_files SET created_at = NOW() - interval '25 hours' WHERE user_id = $1", [me]);
    expect(await F.find(me, spec)).toBe(null);
    expect(await F.prune()).toBeGreaterThanOrEqual(1);
    const you = await user('clear@x.com');
    await F.keep(you, spec, { filename: 'o.md', mime: 'text/markdown', buffer: Buffer.from('x') });
    expect(await F.forget(you)).toBe(1);
    expect(await F.find(you, spec)).toBe(null);
  });

  it('a file past the limit is not kept, and nothing fails', async () => {
    expect(F.KEEP_MAX_BYTES).toBe(150 * 1024 * 1024);
    const me = await user('big@x.com');
    const big = Object.defineProperty(Buffer.alloc(1), 'length', { value: F.KEEP_MAX_BYTES + 1 });
    expect(await F.keep(me, SPEC, { filename: 'x', mime: 'x', buffer: big })).toBe(false);
  });
});
