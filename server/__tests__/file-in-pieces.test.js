import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// "Make long generated files build in pieces, so they're never cut short"
// (2026-11-08). The AI writes a file inside one answer of at most 8,192
// tokens; a long report or spreadsheet stopped there, the JSON repair closed
// what was open, and the file came out short without a word. Now a block
// that ends before its JSON does is finished round by round (fileInPieces.js).
const require = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const F = require('../fileInPieces');
const { repairModelJson } = require('../jsonRepair');
const { generateFile } = require('../fileGenerator');

/** A fake model: answers in order, recording what each round was asked. */
function model(answers) {
  const asked = [];
  const ask = async (system, user) => { asked.push({ system, user }); return answers[asked.length - 1] ?? '{}'; };
  return { ask, asked };
}
const run = (raw, answers, opts = {}) => { const m = model(answers); return F.finish({ raw, repair: repairModelJson, ask: m.ask, request: 'make it', ...opts }).then((r) => ({ ...r, asked: m.asked })); };

describe('a block that stops before its JSON ends is known', () => {
  it('an open string, object or list is cut; a whole object is not', () => {
    expect(F.isCut('{"type":"pdf","sections":[{"heading":"A","body":"text')).toBe(true);
    expect(F.isCut('{"type":"csv","rows":[["1","2"],["3"')).toBe(true);
    expect(F.isCut('{"type":"md","content":"done, with a \\"quote\\" and a } brace"}')).toBe(false);
    expect(F.isCut('not json')).toBe(false);
  });
});

describe('a report cut in a short section: that section is written again, then the rest', () => {
  const raw = '{"type":"pdf","filename":"Report.pdf","title":"Report","sections":[{"heading":"One","body":"First."},{"heading":"Two","body":"Seco';

  it('rounds until the model says it is done, each answer able to stop too', async () => {
    const r = await run(raw, [
      'Sure: {"sections":[{"heading":"Two","body":"Second."},{"heading":"Three","body":"Thi',
      '{"sections":[{"heading":"Three","body":"Third."},{"heading":"Four","body":"Fourth."}],"done":true} and nothing after',
    ]);
    expect(r.spec.sections.map((s) => `${s.heading}:${s.body}`)).toEqual(['One:First.', 'Two:Second.', 'Three:Third.', 'Four:Fourth.']);
    expect([r.rounds, r.complete]).toEqual([2, true]);
  });

  it('each round gets the request, the material and the end of the file, and is told not to repeat it', async () => {
    const r = await run(raw, ['{"sections":[{"heading":"Two","body":"Second."}],"done":true}'], { material: 'Notes from the Q3 meeting' });
    const { system, user } = r.asked[0];
    expect(system).toContain('never repeat anything already in it');
    expect(system).toContain('{"sections":[{"heading":"…","body":"…"}],"done":false}');
    expect(user).toContain('The user asked: "make it"');
    expect(user).toContain('Notes from the Q3 meeting');
    expect(JSON.parse(user.slice(user.indexOf('{'), user.lastIndexOf('}') + 1))).toMatchObject({ sectionsSoFar: 1, headingsSoFar: ['One'] });
  });
});

describe('a long half-written section is kept and continued, never rewritten into the same wall', () => {
  it('its text goes on from exactly where it stopped', async () => {
    const raw = `{"type":"docx","filename":"Long.docx","sections":[{"heading":"All","body":"${'word '.repeat(400)}and then it stop`;
    const r = await run(raw, ['{"continueLast":"s here.","sections":[{"heading":"End","body":"Done."}],"done":true}']);
    expect(r.asked[0].system).toContain('"continueLast"');
    expect(r.spec.sections).toHaveLength(2);
    expect(r.spec.sections[0].body.endsWith('and then it stops here.')).toBe(true);
    expect(r.complete).toBe(true);
  });
});

describe('spreadsheets, CSV and Markdown go on the same way', () => {
  it('a workbook: the next rows of the sheet it stopped in, then any sheets after it', async () => {
    const raw = '{"type":"xlsx","filename":"Big.xlsx","sheets":[{"name":"Q3","headers":["Day","Sales"],"rows":[["1","10"],["2","20"],["3","3';
    const r = await run(raw, ['{"rows":[["3","30"],["4","40"]],"sheets":[{"name":"Q4","headers":["Day","Sales"],"rows":[["1","5"]]}],"done":true}']);
    expect(r.spec.sheets[0].rows).toEqual([['1', '10'], ['2', '20'], ['3', '30'], ['4', '40']]);
    expect(r.spec.sheets.map((s) => s.name)).toEqual(['Q3', 'Q4']);
  });

  it('a CSV: its rows', async () => {
    const r = await run('{"type":"csv","filename":"a.csv","headers":["n"],"rows":[["1"],["2"],["', ['{"rows":[["3"],["4"]],"done":true}']);
    expect(r.spec.rows).toEqual([['1'], ['2'], ['3'], ['4']]);
  });

  it('Markdown: a short half paragraph is written again; one long paragraph goes on mid-sentence', async () => {
    const short = await run('{"type":"md","filename":"a.md","content":"# Plan\\n\\nFirst part.\\n\\nSecond pa', ['{"content":"Second part.\\n\\nThird.","done":true}']);
    expect(short.spec.content).toBe('# Plan\n\nFirst part.\n\nSecond part.\n\nThird.');
    const long = await run(`{"type":"md","filename":"b.md","content":"${'x '.repeat(1000)}and so it go`, ['{"content":"es on.","done":true}']);
    expect(long.spec.content.endsWith('and so it goes on.')).toBe(true);
    // A round that ended on a finished sentence: the next part is a new paragraph.
    const clean = await run('{"type":"md","filename":"c.md","content":"# A\n\nOne.\n\nTw', ['{"content":"Two.","done":false}', '{"content":"Three.","done":true}']);
    expect(clean.spec.content).toBe('# A\n\nOne.\n\nTwo.\n\nThree.');
  });
});

describe('it always ends', () => {
  it('after MAX_ROUNDS rounds, said as not done', async () => {
    expect(F.MAX_ROUNDS).toBe(12);
    const endless = Array.from({ length: 20 }, (_, i) => `{"rows":[["${i}"]],"done":false}`);
    const r = await run('{"type":"csv","headers":["n"],"rows":[["a"],["', endless);
    expect([r.rounds, r.complete, r.spec.rows.length]).toEqual([12, false, 13]);
  });

  it('a round that adds nothing, or is not JSON, or fails, stops it', async () => {
    expect((await run('{"type":"csv","headers":["n"],"rows":[["a"],["', ['{"rows":[],"done":false}'])).rounds).toBe(1);
    expect((await run('{"type":"csv","headers":["n"],"rows":[["a"],["', ['I cannot continue.'])).rounds).toBe(1);
    const m = { ask: async () => { throw new Error('provider down'); } };
    const r = await F.finish({ raw: '{"type":"csv","headers":["n"],"rows":[["a"],["', repair: repairModelJson, ask: m.ask });
    expect(r.spec.rows).toEqual([['a']]);
  });

  it('a spec with nothing that continues is left to the old way', async () => {
    expect(await F.finish({ raw: '{"type":"zip","filename":"x', repair: repairModelJson, ask: async () => '{}' })).toBe(null);
  });
});

describe('the file built from it is whole', () => {
  it('a 300-row workbook from a first answer cut at row 101, in two more rounds', async () => {
    const rows = (from, to) => Array.from({ length: to - from }, (_, i) => [`${from + i}`, `item ${from + i}`]);
    const raw = `{"type":"xlsx","filename":"Inventory.xlsx","sheets":[{"name":"Stock","headers":["#","Item"],"rows":${JSON.stringify(rows(0, 101)).slice(0, -1)},["101","ite`;
    const r = await run(raw, [
      `{"rows":${JSON.stringify(rows(101, 200))},"done":false}`,
      `{"rows":${JSON.stringify(rows(200, 300))},"done":true}`,
    ]);
    const f = await generateFile(r.spec);
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(f.buffer);
    const ws = wb.getWorksheet('Stock');
    expect(ws.rowCount).toBe(301);   // the header and 300 rows
    expect(ws.getRow(301).getCell(2).value).toBe('item 299');
  });
});

describe('the command route finishes a cut file, and saves the whole one', () => {
  const AI = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');

  it('the answer\'s block with no closer and open JSON goes to rounds on the quality model, with progress shown', () => {
    expect(AI).toContain("if (_fileSpec && !/\\[FILE\\][\\s\\S]*?\\[\\/FILE\\]/.test(fullResponse)) {\n      const _done = await _finishFileInPieces(_rawFileJson);");
    expect(AI).toContain("ask: (sys, user) => backgroundCompletion(sys, user, { label: 'file-piece', tier: 'quality', userId, priority: 'high' }),");
    expect(AI).toContain("onRound: (n) => { status('file_gen', `Writing the rest of your file (part ${n + 1})…`); },");
  });

  it('the saved reply carries the whole file, so history rebuilds all of it', () => {
    expect(AI).toContain('if (_at >= 0) fullResponse = `${fullResponse.slice(0, _at)}[FILE]${JSON.stringify(_fileSpec)}[/FILE]`;');
  });

  it('the forced retry\'s own answer, cut, is finished the same way', () => {
    expect(AI).toContain('const m3 = !m2 && forced ? forced.match(/\\[FILE\\]\\s*(\\{[\\s\\S]*)$/) : null;');
    expect(AI).toContain('const _forcedDone = m3 ? await _finishFileInPieces(m3[1]) : null;');
  });
});
