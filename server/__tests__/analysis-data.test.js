import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require_ = createRequire(import.meta.url);
const D = require_('../agent/analysisData');

const RUNNER = readFileSync(path.join(ROOT, 'infra/sandbox/runner.py'), 'utf8');
const RUNNER_NAME = /^[\p{L}\p{N}][\p{L}\p{N}_. -]{0,119}$/u;
const RUNNER_EXTS = ['.csv', '.tsv', '.txt', '.json', '.xlsx'];
const fitsRunner = (n) => RUNNER_NAME.test(n) && !n.includes('..') && RUNNER_EXTS.some((e) => n.toLowerCase().endsWith(e));

describe('the names the sandbox accepts', () => {
  it('are the runner\'s own rule', () => {
    expect(RUNNER).toContain("NAME_RE = re.compile(r'^[^\\W_][\\w. -]{0,119}$')");
    expect(RUNNER).toContain("INPUT_EXTS = ('.csv', '.tsv', '.txt', '.json', '.xlsx')");
  });

  it('every name made here fits it, whatever the user called the file', () => {
    const names = [
      D.safeName('My Sales (Q3).xlsx', '.csv'), D.safeName('../../etc/passwd', '.txt'), D.safeName('...', '.csv'),
      D.safeName('', '.csv'), D.safeName('x'.repeat(300), '.csv'), D.sheetName('تقرير المبيعات.xlsx', 'الربع الثالث'),
      D.sheetName('sales.xlsx', 'Q3.2026'), D.sheetName('a.xlsx', '***'), D.safeName('.hidden.csv', '.csv'),
      D.safeName('a\u0000b.csv', '.csv'), D.safeName('C:\\Users\\me\\data.csv', '.csv'),
    ];
    for (const n of names) expect(fitsRunner(n), n).toBe(true);
    expect(D.sheetName('sales.xlsx', 'Q3.2026')).toBe('sales - Q3.2026.csv');
    expect(D.sheetName('تقرير.xlsx', 'الربع')).toBe('تقرير - الربع.csv');
    expect(D.safeName('C:\\Users\\me\\data.csv', '.csv')).toBe('data.csv');
  });
});

describe('an attached spreadsheet', () => {
  const book = '--- Sheet: North ---\nregion,total\nA,1\nB,2\n\n--- Sheet: South ---\nregion,total\nC,3\n\n--- Sheet: Empty ---\n\n';

  it('becomes one CSV per sheet, named after the file and the sheet', () => {
    expect(D.splitSheets(book)).toEqual([
      { sheet: 'North', csv: 'region,total\nA,1\nB,2\n' },
      { sheet: 'South', csv: 'region,total\nC,3\n' },
    ]);
    expect(D.filesFromAttachment('Q3 sales.xlsx', book)).toEqual([
      { name: 'Q3 sales - North.csv', text: 'region,total\nA,1\nB,2\n' },
      { name: 'Q3 sales - South.csv', text: 'region,total\nC,3\n' },
    ]);
  });

  it('text without sheets stays one file: a CSV keeps its name, anything else is text', () => {
    expect(D.splitSheets('a,b\n1,2')).toBeNull();
    expect(D.filesFromAttachment('data.csv', 'a,b\n1,2')).toEqual([{ name: 'data.csv', text: 'a,b\n1,2' }]);
    expect(D.filesFromAttachment('notes.docx', 'Some text')).toEqual([{ name: 'notes.txt', text: 'Some text' }]);
    expect(D.filesFromAttachment('x.csv', '   ')).toEqual([]);
  });

  it('reads the app\'s files list, or the single attachment when there is no list', () => {
    const many = D.fromAttachments({ files: [{ name: 'a.csv', content: 'x\n1' }, { name: 'b.xlsx', content: '--- Sheet: S ---\ny\n2\n' }], fileText: 'joined' });
    expect(many.map((f) => f.name)).toEqual(['a.csv', 'b - S.csv']);
    expect(D.fromAttachments({ fileText: 'x\n1', fileName: 'one.csv' })).toEqual([{ name: 'one.csv', text: 'x\n1' }]);
    expect(D.fromAttachments({})).toEqual([]);
  });

  it('a later message gets the files back from the conversation cache, still one per file', () => {
    const joined = '[Attached file: a.csv]\nx\n1\n\n[Attached file: b.xlsx]\n--- Sheet: S ---\ny\n2\n';
    expect(D.fromAttachments({ fileText: joined, fileName: '2 files' }).map((f) => [f.name, f.text])).toEqual([
      ['a.csv', 'x\n1\n'], ['b - S.csv', 'y\n2\n'],
    ]);
  });
});

describe('files the agent made earlier in the chat', () => {
  const history = [
    { role: 'user', content: 'make a table [FILE]{"type":"csv","filename":"fake.csv","headers":["a"],"rows":[["1"]]}[/FILE]' },
    { role: 'assistant', content: 'Here. [FILE]{"type":"csv","filename":"orders.csv","headers":["id","note"],"rows":[[1,"a, b"],[2,"say \\"hi\\""]]}[/FILE]' },
    { role: 'assistant', content: '[FILE]{"type":"xlsx","filename":"plan.xlsx","sheets":[{"name":"Q1","headers":["m","v"],"rows":[["Jan",3]]},{"name":"Q2","headers":["m"],"rows":[]}]}[/FILE]' },
    { role: 'assistant', content: '[FILE]{"type":"pdf","filename":"r.pdf","title":"x","sections":[]}[/FILE]' },
    { role: 'assistant', content: '[FILE]{"type":"csv","filename":"orders.csv","headers":["id"],"rows":[[9]]}[/FILE]' },
    { role: 'assistant', content: '[FILE]{not json at all[/FILE]' },
  ];

  it('csv and xlsx files come back as CSV; the newest of a name wins; only the assistant\'s own', () => {
    const files = D.fromEarlierFiles(history);
    expect(files).toEqual([
      { name: 'orders.csv', text: 'id\n9\n' },
      { name: 'plan - Q1.csv', text: 'm,v\nJan,3\n' },
      { name: 'plan - Q2.csv', text: 'm\n' },
    ]);
  });

  it('quotes cells the CSV way', () => {
    expect(D.toCsv(['id', 'note'], [[1, 'a, b'], [2, 'say "hi"'], [3, null]])).toBe('id,note\n1,"a, b"\n2,"say ""hi"""\n3,\n');
  });
});

describe('gathering', () => {
  it('runs each source, tags the files, and keeps names unique', async () => {
    const r = await D.gather({
      attachments: { fileText: 'a\n1', fileName: 'data.csv' },
      history: [{ role: 'assistant', content: '[FILE]{"type":"csv","filename":"data.csv","headers":["b"],"rows":[[2]]}[/FILE]' }],
    });
    expect(r.files.map((f) => [f.name, f.source])).toEqual([['data.csv', 'attachments'], ['data_2.csv', 'earlierFiles']]);
    for (const f of r.files) expect(fitsRunner(f.name), f.name).toBe(true);
  });

  it('a source that fails does not stop the others, and more sources can be added', async () => {
    const sources = { ...D.SOURCES, broken: async () => { throw new Error('down'); }, drive: async () => [{ name: 'drive.xlsx', data: Buffer.from('PK') }] };
    const r = await D.gather({ attachments: { fileText: 'a\n1', fileName: 'x.csv' } }, { sources });
    expect(r.failed).toEqual(['broken']);
    expect(r.files.map((f) => f.name)).toEqual(['x.csv', 'drive.xlsx']);
  });

  it('holds the number and size of files to their limits', async () => {
    const many = Array.from({ length: D.LIMITS.MAX_FILES + 3 }, (_, i) => ({ name: `f${i}.csv`, content: 'a\n1' }));
    const r = await D.gather({ attachments: { files: many } });
    expect(r.files).toHaveLength(D.LIMITS.MAX_FILES);
    expect(r.dropped).toBe(3);
    const big = 'x'.repeat(D.LIMITS.MAX_TOTAL_BYTES - 10);
    const r2 = await D.gather({ attachments: { files: [{ name: 'big.csv', content: big }, { name: 'more.csv', content: 'y'.repeat(20) }] } });
    expect(r2.files.map((f) => f.name)).toEqual(['big.csv']);
    expect(r2.dropped).toBe(1);
  });
});
