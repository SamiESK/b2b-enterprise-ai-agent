import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const P = require('../skillProposals');
const D = require('../drafts');
const AC = require('../answerContinue');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const AI = readFileSync(path.resolve(HERE, '../routes/ai.js'), 'utf8');

const CO = '11111111-1111-4111-8111-111111111111';
const FILES = [{ name: 'march.csv', text: 'Region,Amount\nNorth,5\n' }];
const OK = { okRuns: 1, runs: 1, program: 'import pandas as pd\ndf = pd.read_csv("march.csv")\nprint(df["Amount"].sum())' };
const DB = { query: async (sql) => {
  if (/count\(\*\)/.test(sql)) return { rows: [{ n: 0 }] };
  if (/^\s*INSERT INTO skill_proposals/.test(sql)) return { rows: [{ id: 'p1', status: 'pending', fresh: true }] };
  return { rows: [], rowCount: 0 };
} };
const kept = async () => (await P.capture({ companyId: CO, result: OK, files: FILES }, { db: DB, isOn: async () => true, describe: async () => 'd' })).step;
const AS_TEXT = '\n\nYour organization keeps the program used for this calculation, with names and other values taken out, so that an admin can review it as a company skill. Your request, your files and the values in them are not kept with it.';

function turn(chunks, step, { cut = false, asText = '' } = {}) {
  const events = [];
  if (step) events.push({ type: 'step', step });
  for (const c of chunks) events.push({ type: 'chunk', content: c });
  if (asText) events.push({ type: 'chunk', content: asText });
  events.push({ type: 'done', ...(cut ? { cut: true, continuable: true } : {}) });
  return {
    events,
    answer: events.filter((e) => e.type === 'chunk').map((e) => e.content).join(''),
    steps: events.filter((e) => e.type === 'step').map((e) => e.step),
  };
}

describe('the notice that a program is kept', () => {
  it('is a step shown with the answer, and its wording is true', async () => {
    const step = await kept();
    expect(step).toEqual({ id: 'skill-proposal', state: 'done', label: 'Program kept for an admin to review as a company skill', result: 'values taken out, column names kept' });
    expect(JSON.stringify(step)).not.toMatch(/files .* not kept|nothing .* kept/i);
    expect(step.label.length).toBeLessThanOrEqual(80);
  });

  it('a normal answer: the step is shown and the answer text is only the answer', async () => {
    const step = await kept();
    const t = turn(['The total is ', '5.'], step);
    expect(t.steps).toEqual([step]);
    expect(t.answer).toBe('The total is 5.');
    expect(turn(['The total is ', '5.'], null, { asText: AS_TEXT }).answer).toContain('Your organization keeps the program');
  });

  it('a pasted answer with no draft block: the pasted text has no notice in it', async () => {
    const step = await kept();
    const t = turn(['The total for March is 5.'], step);
    expect(D.hasDraft(t.answer)).toBe(false);
    expect(D.pasteTextOf(t.answer)).toBe('The total for March is 5.');
    const before = turn(['The total for March is 5.'], null, { asText: AS_TEXT });
    expect(D.pasteTextOf(before.answer)).toContain('Your organization keeps the program');
  });

  it('a cut answer: nothing sits between the cut text and its continuation', async () => {
    const step = await kept();
    const next = ' 900 and East 400.';
    const t = turn(['The totals by region are North 1,200, South'], step, { cut: true });
    expect(AC.cutWhere(t.answer)).toBe('text');
    expect(t.answer + AC.joinAt(t.answer, next)).toBe('The totals by region are North 1,200, South 900 and East 400.');
    const before = turn(['The totals by region are North 1,200, South'], null, { cut: true, asText: AS_TEXT });
    const joined = before.answer + AC.joinAt(before.answer, next);
    expect(joined.indexOf('Your organization keeps')).toBeGreaterThan(joined.indexOf('South'));
    expect(joined.indexOf('Your organization keeps')).toBeLessThan(joined.indexOf('900 and East'));
  });
});

describe('the chat route', () => {
  it('sends the notice as a step right after the calculation and never as answer text', () => {
    const send = "if (_kept && _kept.kept === true) _sse({ type: 'step', step: _kept.step });";
    expect(AI).toContain(send);
    expect(AI.split('_kept').length - 1).toBe(4);
    expect(AI).not.toContain('_proposalNote');
    expect(AI.split("require('../skillProposals')").length - 1).toBe(1);
    const from = AI.indexOf(send);
    const calc = AI.lastIndexOf('_AN.analyzeForTurn({', from);
    expect(calc).toBeGreaterThan(0);
    expect(AI.slice(calc, from)).not.toContain('fullResponse +=');
  });

  it('adds nothing about proposals where the answer ends, is cut, or gets its source links', () => {
    const cut = AI.indexOf('if (_answerCut) {');
    const links = AI.indexOf('const _links = _answerCut || _continuing');
    expect(cut).toBeGreaterThan(0);
    expect(links).toBeGreaterThan(cut);
    const between = AI.slice(cut, links);
    expect(between).not.toMatch(/skillProposals|_kept|notice/i);
    expect(between).not.toContain('fullResponse +=');
  });
});
