import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { brandKitDb, png, jpeg } = require('./fixtures/brandKitDb');

const CO = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ME = '33333333-3333-4333-8333-333333333333';

const paths = { db: require.resolve('../db'), kit: require.resolve('../companyBrandKit') };
const saved = {};
let db, K;

beforeAll(() => {
  db = brandKitDb();
  for (const p of Object.values(paths)) saved[p] = require.cache[p];
  require.cache[paths.db] = { id: paths.db, filename: paths.db, loaded: true, exports: { pool: { query: (...a) => db.query(...a) } } };
  delete require.cache[paths.kit];
  K = require('../companyBrandKit');
});

afterAll(() => {
  for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
});

beforeEach(() => { db.rows.clear(); });

const refused = (fn) => { try { fn(); } catch (e) { return e; } throw new Error('was not refused'); };

describe('what a brand kit accepts', () => {
  it('takes colours as #RRGGBB and keeps them in capitals without the #', () => {
    expect(K.clean({ primary: '#1a4f8b', accent: '#B8451F' })).toEqual({ primary_color: '1A4F8B', accent_color: 'B8451F' });
  });

  it('refuses a colour in any other form, with a message that shows the form', () => {
    for (const bad of ['1A4F8B', '#1A4', 'navy', 'rgb(26,79,139)', '#1A4F8G', 12, {}]) {
      const e = refused(() => K.clean({ primary: bad }));
      expect(e).toMatchObject({ status: 400, code: 'bad_colour' });
      expect(e.message).toBe('The primary colour must look like #RRGGBB, for example #1A4F8B.');
    }
  });

  it('refuses a heading colour too light to read on white, and says the contrast it has and needs', () => {
    const e = refused(() => K.clean({ primary: '#FFD400' }));
    expect(e).toMatchObject({ status: 400, code: 'low_contrast' });
    expect(e.message).toBe('The primary colour #FFD400 is too light to read on a white page: headings need a contrast of at least 4.5 to 1 and this one has 1.4 to 1. Pick a darker colour.');
    expect(refused(() => K.clean({ primary: '#8A8A8A' })).code).toBe('low_contrast');
    expect(K.clean({ primary: '#767676' })).toEqual({ primary_color: '767676' });
  });

  it('lets the accent be lighter than the heading colour, but not unreadable', () => {
    expect(K.clean({ accent: '#8A8A8A' })).toEqual({ accent_color: '8A8A8A' });
    const e = refused(() => K.clean({ accent: '#F2C94C' }));
    expect(e.code).toBe('low_contrast');
    expect(e.message).toContain('key figures and lines need a contrast of at least 3 to 1');
  });

  it('measures contrast the WCAG way', () => {
    expect(K.contrastWithWhite('000000')).toBeCloseTo(21, 5);
    expect(K.contrastWithWhite('#FFFFFF')).toBeCloseTo(1, 5);
    expect(K.contrastWithWhite('767676')).toBeGreaterThanOrEqual(4.5);
    expect(K.contrastWithWhite('777777')).toBeLessThan(4.5);
  });

  it('takes fonts only from the list, whatever their case', () => {
    expect(K.clean({ headingFont: 'georgia', bodyFont: ' trebuchet  ms ' })).toEqual({ heading_font: 'Georgia', body_font: 'Trebuchet MS' });
    const e = refused(() => K.clean({ headingFont: 'Comic Sans MS' }));
    expect(e).toMatchObject({ status: 400, code: 'bad_font' });
    expect(e.message).toBe(`The heading font must be one of: ${K.FONT_NAMES.join(', ')}.`);
    expect(K.FONT_NAMES).toEqual(['Calibri', 'Arial', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Cambria', 'Georgia', 'Garamond', 'Times New Roman', 'Courier New']);
  });

  it('caps the footer line and refuses a longer one whole, never cutting it', () => {
    expect(K.clean({ footer: '  Northfield Supplies   Confidential ' })).toEqual({ footer_text: 'Northfield Supplies Confidential' });
    expect(K.clean({ footer: 'x'.repeat(100) }).footer_text).toHaveLength(100);
    const e = refused(() => K.clean({ footer: 'x'.repeat(101) }));
    expect(e).toMatchObject({ status: 400, code: 'footer_long' });
    expect(e.message).toBe('The footer line can be up to 100 characters; this one has 101.');
    expect(refused(() => K.clean({ footer: 'one\ntwo' })).code).toBe('bad_footer');
    expect(refused(() => K.clean({ footer: 'bell\u0007' })).code).toBe('bad_footer');
    expect(refused(() => K.clean({ footer: 42 })).code).toBe('bad_footer');
  });

  it('clears a field with null or an empty text', () => {
    expect(K.clean({ primary: null, accent: '', headingFont: null, bodyFont: '', footer: '' })).toEqual({ primary_color: null, accent_color: null, heading_font: null, body_font: null, footer_text: null });
  });

  it('refuses a field it does not have, a flag that is not true or false, and an empty change', () => {
    expect(refused(() => K.clean({ logoUrl: 'https://example.com/logo.png' }))).toMatchObject({ status: 400, code: 'unknown_field' });
    expect(refused(() => K.clean({ enabled: 'yes' })).code).toBe('bad_flag');
    expect(refused(() => K.clean({ logoOnEverySlide: 1 })).code).toBe('bad_flag');
    expect(refused(() => K.clean({})).code).toBe('nothing_to_change');
    expect(refused(() => K.clean(null)).code).toBe('nothing_to_change');
  });

  it('takes no logo in the settings: not as a link, not as text; only null, to take it off', () => {
    expect(refused(() => K.clean({ logo: 'https://example.com/logo.png' })).code).toBe('bad_logo');
    expect(refused(() => K.clean({ logo: { data: 'aGk=' } })).code).toBe('bad_logo');
    expect(K.clean({ logo: null })).toEqual({ logo: null, logo_mime: null, logo_hash: null, logo_width: null, logo_height: null });
  });
});

describe('the logo is checked by what is in the file', () => {
  it('takes a PNG and a JPEG and reads their size', () => {
    expect(K.checkLogo(png(240, 80))).toMatchObject({ mime: 'image/png', width: 240, height: 80 });
    expect(K.checkLogo(jpeg(200, 64))).toMatchObject({ mime: 'image/jpeg', width: 200, height: 64 });
    expect(K.checkLogo(png(240, 80)).hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it('refuses anything else, whatever it is called', () => {
    for (const bad of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('GIF89a' + 'x'.repeat(40)), Buffer.from('%PDF-1.7 ' + 'x'.repeat(40)), Buffer.from('https://example.com/logo.png')]) {
      const e = refused(() => K.checkLogo(bad));
      expect(e).toMatchObject({ status: 400, code: 'bad_logo' });
      expect(e.message).toBe('The logo must be a PNG or JPEG image. This file is neither, whatever its name says.');
    }
    expect(refused(() => K.checkLogo(Buffer.alloc(0))).code).toBe('bad_logo');
    expect(refused(() => K.checkLogo('not a buffer')).code).toBe('bad_logo');
  });

  it('refuses a PNG or JPEG that is cut short or damaged', () => {
    const good = png(240, 80);
    expect(refused(() => K.checkLogo(good.subarray(0, good.length - 20))).message).toContain('damaged or cut short');
    const flipped = Buffer.from(good); flipped[45] ^= 0xff;
    expect(refused(() => K.checkLogo(flipped)).code).toBe('bad_logo');
    const j = jpeg(200, 64);
    expect(refused(() => K.checkLogo(j.subarray(0, 120))).message).toContain('damaged or cut short');
  });

  it('refuses a file over 1 MB, a picture under 32 pixels and one over 2000 pixels', () => {
    const big = Buffer.concat([png(240, 80), Buffer.alloc(1024 * 1024)]);
    expect(refused(() => K.checkLogo(big))).toMatchObject({ status: 413, code: 'logo_large' });
    expect(refused(() => K.checkLogo(png(31, 80))).message).toBe('The logo must be at least 32 by 32 pixels; this one is 31 by 80.');
    expect(refused(() => K.checkLogo(png(2001, 40))).message).toBe('The logo can be up to 2000 by 2000 pixels; this one is 2001 by 40.');
  });

  it('refuses a 16-bit PNG and says how to fix it', () => {
    const deep = png(240, 80); deep[24] = 16;
    expect(refused(() => K.checkLogo(deep)).message).toMatch(/16-bit PNG|damaged/);
  });
});

describe('one brand kit per company', () => {
  it('a company starts with none', async () => {
    expect(await K.get(CO)).toBeNull();
    expect(await K.forFiles(CO)).toBeNull();
  });

  it('setting some fields keeps the others', async () => {
    await K.set(CO, { primary: '#1A4F8B', headingFont: 'Georgia' }, { by: ME });
    const kit = await K.set(CO, { accent: '#B8451F', footer: 'Northfield Supplies' }, { by: ME });
    expect(kit).toMatchObject({ enabled: true, primary: '#1A4F8B', accent: '#B8451F', headingFont: 'Georgia', bodyFont: null, footer: 'Northfield Supplies', logo: null, logoOnEverySlide: false });
    expect(kit.pdfFonts).toEqual({ heading: 'Times', body: 'Helvetica' });
    expect(db.rows.get(CO).updated_by).toBe(ME);
  });

  it('a refused change stores nothing', async () => {
    await expect(K.set(CO, { primary: '#1A4F8B', accent: '#FFFF00' })).rejects.toMatchObject({ code: 'low_contrast' });
    expect(db.rows.size).toBe(0);
    await expect(K.setLogo(CO, Buffer.from('nope'))).rejects.toMatchObject({ code: 'bad_logo' });
    expect(db.rows.size).toBe(0);
  });

  it('the logo is stored as the bytes that were sent, and can be taken off again', async () => {
    const file = png(240, 80);
    const kit = await K.setLogo(CO, file, { by: ME });
    expect(kit.logo).toEqual({ type: 'image/png', bytes: file.length, width: 240, height: 80, hash: K.checkLogo(file).hash });
    expect(db.rows.get(CO).logo.equals(file)).toBe(true);
    expect((await K.forFiles(CO)).logo.buffer.equals(file)).toBe(true);
    expect((await K.set(CO, { logo: null })).logo).toBeNull();
    expect(await K.forFiles(CO)).toBeNull();
  });

  it('what the file builders get: nothing while the kit is off or empty', async () => {
    await K.set(CO, { primary: '#1A4F8B', bodyFont: 'Georgia', footer: 'Northfield Supplies', logoOnEverySlide: true });
    expect(await K.forFiles(CO)).toEqual({ primary: '1A4F8B', accent: null, headingFont: null, bodyFont: 'Georgia', headingFamily: null, bodyFamily: 'serif', footer: 'Northfield Supplies', logo: null, logoOnEverySlide: true });
    await K.set(CO, { enabled: false });
    expect(await K.forFiles(CO)).toBeNull();
    expect((await K.get(CO)).enabled).toBe(false);
    await K.set(CO, { enabled: true, primary: null, bodyFont: null, footer: null });
    expect(await K.forFiles(CO)).toBeNull();
  });

  it('one company never gets another company\'s kit', async () => {
    await K.set(CO, { primary: '#1A4F8B' });
    await K.setLogo(CO, png(240, 80));
    expect(await K.get(OTHER)).toBeNull();
    expect(await K.forFiles(OTHER)).toBeNull();
    await K.set(OTHER, { primary: '#5B2A86' });
    expect((await K.forFiles(OTHER))).toMatchObject({ primary: '5B2A86', logo: null });
    expect((await K.forFiles(CO)).primary).toBe('1A4F8B');
    await K.remove(OTHER);
    expect(await K.get(OTHER)).toBeNull();
    expect((await K.get(CO)).primary).toBe('#1A4F8B');
  });

  it('removing a kit that is not there says so; a bad company id finds nothing', async () => {
    await expect(K.remove(CO)).rejects.toMatchObject({ status: 404, code: 'no_kit' });
    await expect(K.get('not-an-id')).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(await K.forFiles('not-an-id')).toBeNull();
    expect(await K.forFiles(null)).toBeNull();
  });
});

describe('the table', () => {
  it('is created only if missing, with row level security, and goes with the company', () => {
    const { STATEMENTS } = require('../migrations');
    const create = STATEMENTS.filter((s) => /company_brand_kits/.test(s));
    expect(create).toHaveLength(2);
    expect(create[0]).toMatch(/^CREATE TABLE IF NOT EXISTS company_brand_kits \(/);
    expect(create[0]).toContain('company_id        UUID PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE');
    expect(create[0]).toContain("octet_length(logo) <= 1048576");
    expect(create[1]).toBe('ALTER TABLE company_brand_kits ENABLE ROW LEVEL SECURITY');
  });
});
