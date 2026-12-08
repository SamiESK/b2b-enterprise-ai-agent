import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync, mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseFileMeta } from '../../shared/action-cards.js';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const require_ = createRequire(import.meta.url);
const STAGED = (() => {
  const m = read('scripts/stage-server.js').match(/const FILES\s*=\s*\[([^\]]+)\]/);
  if (!m) throw new Error('stage-server.js: FILES not found');
  return [...m[1].matchAll(/'([^']+\.js)'/g)].map((x) => x[1]);
})();

const tmp = mkdtempSync(path.join(D, '.pptx-stage-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('a PowerPoint file on the desktop', () => {
  it('the card says what it is making while the block streams in', () => {
    expect(parseFileMeta('[FILE]{"type":"pptx","filename":"q3.pptx","title":"Q3')).toEqual({ format: 'PPTX', name: 'q3' });
    expect(parseFileMeta('[FILE]{"type":"powerpoint","filename":"plan.pptx"')).toEqual({ format: 'PPTX', name: 'plan' });
  });

  it('the app stages the generator and its theme module, and carries the library itself', () => {
    expect(STAGED).toContain('fileGenerator.js');
    expect(STAGED).toContain('pptxTheme.js');
    expect(STAGED).toContain('fileSpecGuard.js');
    expect(STAGED).toContain('diagramLayout.js');
    const pkg = JSON.parse(read('package.json'));
    const lock = JSON.parse(read('package-lock.json'));
    expect(pkg.dependencies.pptxgenjs).toMatch(/^\d+\.\d+\.\d+$/);
    expect(lock.packages['node_modules/pptxgenjs'].version).toBe(pkg.dependencies.pptxgenjs);
    const root = JSON.parse(readFileSync(path.resolve(D, '..', 'package.json'), 'utf8'));
    expect(root.dependencies.pptxgenjs).toBe(pkg.dependencies.pptxgenjs);
  });

  it('a card from history is made again from its spec by the staged generator, with only the app\'s own packages', async () => {
    for (const f of ['fileGenerator.js', 'fileSpecGuard.js', 'diagramLayout.js', 'pptxTheme.js']) copyFileSync(path.resolve(D, '..', 'server', f), path.join(tmp, f));
    expect(require_.resolve('pptxgenjs', { paths: [tmp] }).startsWith(path.join(D, 'node_modules'))).toBe(true);
    const { generateFile } = require_(path.join(tmp, 'fileGenerator.js'));
    const spec = { type: 'pptx', filename: 'q3', title: 'Q3', slides: [{ title: 'Revenue', bullets: ['Up'], chart: { type: 'line', labels: ['Jul', 'Aug'], series: [{ name: 'R', values: [1, 2] }] } }] };
    const f = await generateFile(spec);
    expect([f.filename, f.mime]).toEqual(['q3.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation']);
    const JSZip = require_('jszip');
    const zip = await JSZip.loadAsync(f.buffer);
    const names = Object.keys(zip.files);
    expect(names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))).toHaveLength(2);
    expect(await zip.file('ppt/charts/chart1.xml').async('string')).toContain('<c:lineChart>');
    expect(read('ipc/files.js')).toMatch(/const \{ generateFile \} = require\(pathMod\.join\(serverDir, 'fileGenerator'\)\);\s*const \{ buffer, mime, filename \} = await generateFile\(spec\);/);
  });

  it('Help says it can make one', () => {
    expect(read('src/overlay/help-content.js')).toContain('a file (PDF, Word, Excel, CSV, Markdown or PowerPoint)');
  });
});
