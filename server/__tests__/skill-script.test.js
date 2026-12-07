import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SS = require('../agent/skillScript');

const FILES = [
  { name: 'Q3 sales - Sheet1.csv', text: 'Region,Amount,Rep\nNorth,1200,A\nSouth,900,B\n' },
  { name: 'targets.csv', text: '"Region",Target\nNorth,1000\n' },
];

const PROGRAM = [
  'import pandas as pd',
  '# load the data',
  'df = pd.read_csv("Q3 sales - Sheet1.csv")',
  't = pd.read_csv("targets.csv")',
  'm = df.groupby("Region")["Amount"].sum().reset_index().merge(t, on="Region")  # join',
  '',
  '',
  'm["gap"] = m["Amount"] - m["Target"]',
  'print(m.to_string())',
  'm.plot(x="Region", y="gap")',
  'import matplotlib.pyplot as plt',
  'plt.savefig("gap.png", dpi=150)',
].join('\n');

describe('preparing a program for a proposal', () => {
  it('replaces the attached file names with placeholders and drops comments and blank runs', () => {
    const p = SS.prepare(PROGRAM, FILES);
    expect(p.program).toContain('pd.read_csv("input_1.csv")');
    expect(p.program).toContain('pd.read_csv("input_2.csv")');
    expect(p.program).not.toContain('Q3 sales');
    expect(p.program).not.toContain('targets.csv');
    expect(p.program).not.toMatch(/#/);
    expect(p.program).not.toMatch(/\n\n\n/);
  });

  it('keeps a # inside a string', () => {
    expect(SS.stripComments('print("#1")  # note')).toBe('print("#1")');
  });

  it('lists the input kinds, the columns the program uses and the output kinds', () => {
    const p = SS.prepare(PROGRAM, FILES);
    expect(p.inputs).toEqual(['CSV']);
    expect(p.columns).toEqual(['Region', 'Amount', 'Target']);
    expect(p.columns).not.toContain('Rep');
    expect(p.outputs).toEqual(['chart (PNG)', 'printed results']);
    expect(SS.inputKinds('pd.read_excel("input_1.xlsx")')).toEqual(['Excel']);
    expect(SS.outputKinds('df.to_csv("out.csv")')).toEqual(['table (CSV)']);
  });

  it('gives the same hash when only comments, spacing or the file names differ', () => {
    const a = SS.prepare(PROGRAM, FILES);
    const b = SS.prepare(`${PROGRAM.replace('# load the data', '# read it').replace('dpi=150)', 'dpi=150)   ')}\n\n`, FILES);
    const other = [{ name: 'October.csv', text: 'Region,Amount\n' }, { name: 'goals.csv', text: 'Region,Target\n' }];
    const c = SS.prepare(PROGRAM.replace('Q3 sales - Sheet1.csv', 'October.csv').replace('targets.csv', 'goals.csv'), other);
    expect(b.hash).toBe(a.hash);
    expect(c.hash).toBe(a.hash);
    expect(SS.prepare(PROGRAM.replace('sum()', 'mean()'), FILES).hash).not.toBe(a.hash);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('the "may hold data" check', () => {
  it('passes a normal program', () => {
    expect(SS.dataCheck(SS.prepare(PROGRAM, FILES).program)).toEqual([]);
  });

  it('flags a long text value', () => {
    expect(SS.dataCheck(`x = "${'a'.repeat(SS.LONG_TEXT + 1)}"`)).toEqual(['long_text']);
    expect(SS.dataCheck(`x = "${'a'.repeat(SS.LONG_TEXT)}"`)).toEqual([]);
  });

  it('flags a written-out list of values, but not a short one or a list of names in code', () => {
    const vals = Array.from({ length: SS.LONG_LIST }, (_, i) => i * 3);
    expect(SS.dataCheck(`v = [${vals.join(', ')}]`)).toEqual(['long_list']);
    expect(SS.dataCheck(`v = {${vals.map((n) => `"k${n}": ${n}`).join(', ')}}`)).toEqual(['long_list']);
    expect(SS.dataCheck(`v = [${vals.slice(1).join(', ')}]`)).toEqual([]);
    expect(SS.dataCheck(`v = [${vals.map((n) => `a${n}`).join(', ')}]`)).toEqual([]);
  });

  it('flags many large numbers, a very long number and an email address', () => {
    const many = Array.from({ length: SS.BIG_NUMBERS + 1 }, (_, i) => `x${i} = ${1000 + i}`).join('\n');
    expect(SS.dataCheck(many)).toEqual(['many_numbers']);
    expect(SS.dataCheck(many.split('\n').slice(1).join('\n'))).toEqual([]);
    expect(SS.dataCheck('acct = 123456789')).toEqual(['long_number']);
    expect(SS.dataCheck('to = "someone@example.com"')).toEqual(['email']);
  });

  it('has a plain sentence for each reason', () => {
    for (const k of ['long_text', 'long_list', 'many_numbers', 'long_number', 'email']) expect(SS.DATA_REASONS[k]).toMatch(/^It has /);
  });
});

describe('running an approved program', () => {
  it('puts the attached file names back in order', () => {
    const p = SS.prepare(PROGRAM, FILES).program;
    const now = [{ name: 'Nov.csv' }, { name: 'goals.csv' }];
    const bound = SS.bind(p, now);
    expect(bound).toContain('pd.read_csv("Nov.csv")');
    expect(bound).toContain('pd.read_csv("goals.csv")');
    expect(SS.bind(p, [now[0]])).toContain('pd.read_csv("input_2.csv")');
  });

  it('tells the analyst the program runs first, and when files are missing', () => {
    expect(SS.programNote('')).toBe('');
    const p = SS.prepare(PROGRAM, FILES).program;
    expect(SS.programNote(p, [{ name: 'a.csv' }, { name: 'b.csv' }])).toMatch(/APPROVED PROGRAM.*first run_python call/);
    expect(SS.programNote(p, [{ name: 'a.csv' }, { name: 'b.csv' }])).not.toMatch(/missing/);
    expect(SS.programNote(p, [{ name: 'a.csv' }])).toMatch(/input_2\): say what is missing/);
  });
});
