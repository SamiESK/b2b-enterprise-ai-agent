import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => readFileSync(path.resolve(SERVER, ...p), 'utf8');
const { png } = require('./fixtures/brandKitDb');
const F = require('../generatedFiles');
const JSZip = require('jszip');

const CO = '11111111-1111-4111-8111-111111111111';
const KIT = { primary: '1A4F8B', accent: 'B8451F', footer: 'Northfield Supplies, internal', logo: { buffer: png(240, 80), mime: 'image/png' } };
const SPEC = { type: 'docx', filename: 'Report.docx', title: 'Report', sections: [{ heading: 'Summary', body: 'Text' }] };
const noRows = { query: async () => ({ rows: [] }) };
const keptRow = { query: async () => ({ rows: [{ filename: 'Report.docx', mime: 'application/x', bytes: Buffer.from('kept copy') }] }) };

describe('a file rebuilt after its kept copy is gone keeps the brand (#223)', () => {
  it('builds with the company brand kit', async () => {
    const asked = [];
    const g = await F.fileFor('u1', SPEC, { db: noRows, companyId: CO, loadBrand: async (id) => { asked.push(id); return KIT; } });
    expect(asked).toEqual([CO]);
    expect(g.kept).toBe(false);
    expect(g.brandMissed).toBe(false);
    const zip = await JSZip.loadAsync(g.buffer);
    expect(await zip.file('word/styles.xml').async('string')).toContain('<w:color w:val="1A4F8B"/>');
    expect(Object.keys(zip.files).some((n) => n.startsWith('word/media/'))).toBe(true);
  });

  it('a person with no company gets the plain file and no brand lookup', async () => {
    let asked = 0;
    const g = await F.fileFor('u1', SPEC, { db: noRows, loadBrand: async () => { asked++; return KIT; } });
    expect(asked).toBe(0);
    expect(g.brandMissed).toBe(false);
    const zip = await JSZip.loadAsync(g.buffer);
    expect(await zip.file('word/styles.xml').async('string')).not.toContain('1A4F8B');
  });

  it('a brand that cannot be loaded still gives the file, and says so', async () => {
    const g = await F.fileFor('u1', SPEC, { db: noRows, companyId: CO, loadBrand: async () => { throw new Error('db down'); } });
    expect(g.buffer.length).toBeGreaterThan(0);
    expect(g.brandMissed).toBe(true);
    expect(F.BRAND_MISSED_NOTE).toMatch(/brand could not be loaded/);
  });

  it('a kept copy is sent as it is, with no rebuild', async () => {
    const g = await F.fileFor('u1', SPEC, { db: keptRow, companyId: CO, loadBrand: async () => { throw new Error('not needed'); }, generate: async () => { throw new Error('not needed'); } });
    expect(g.kept).toBe(true);
    expect(g.buffer.toString()).toBe('kept copy');
  });

  it('Save to Drive, the save and send actions, the chat and the rebuild route all pass the company', () => {
    expect(read('routes/integrations.js')).toContain("fileFor(userId, b.spec, { companyId: req.company ? req.company.id : null })");
    expect(read('integrations/actions.js')).toContain("fileFor(ctx && ctx.userId, spec, { companyId: ctx && ctx.company ? ctx.company.id : null })");
    const ai = read('routes/ai.js');
    expect(ai).toContain("router.post('/files/rebuild',");
    expect(ai).toContain("fileFor(userId, spec, { companyId: req.company ? req.company.id : null })");
    expect(ai).toContain("const _fileOpts = { companyId: req.company ? req.company.id : null, brandKit: _brandKit };");
    expect(ai).toContain('await generateFile(spec, _fileImages, _fileOpts)');
  });
});
