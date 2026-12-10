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
    expect(SS.dataCheck('acct = 123456789')).toEqual(['long_number', 'id_number']);
    expect(SS.dataCheck('to = "someone@example.com"')).toEqual(['email']);
  });

  it('has a plain sentence for each reason', () => {
    for (const k of ['long_text', 'long_list', 'many_numbers', 'long_number', 'email', 'id_number']) expect(SS.DATA_REASONS[k]).toMatch(/^It has /);
  });

  it('flags an id-like number of 5 or more digits, but not a round figure or a year', () => {
    expect(SS.dataCheck('print(df[df["Id"] == 40917])')).toEqual(['id_number']);
    expect(SS.dataCheck('x = 1234.5\ny = 12345.67')).toEqual(['id_number']);
    expect(SS.dataCheck('big = df[df["Amount"] > 25000]\nm = 1500000\ny = 2024')).toEqual([]);
  });
});

describe('taking values out of the program', () => {
  const STAFF = [{ name: 'staff.csv', text: 'Employee,Salary,Email\nFatima Saleh,5100,fatima.saleh@example.com\nomar,4800,o@example.com\n' }];

  it('takes out names, emails, phone numbers and ids written as text, keeping the column names', () => {
    const code = [
      'import pandas as pd',
      'df = pd.read_csv("staff.csv")',
      'print(df[df["Employee"]=="Fatima Saleh"]["Salary"])',
      "print(df[df['Email'] == 'fatima.saleh@example.com'])",
      'phone = "+1 555 0100"',
      'emp = "EMP-40917"',
      'print(df[df["Employee"].str.contains("omar")])',
    ].join('\n');
    const p = SS.prepare(code, STAFF);
    for (const bit of ['Fatima', 'Saleh', 'example.com', '555', '40917', 'omar', 'staff.csv']) expect(p.program, bit).not.toContain(bit);
    expect(p.program).toContain('print(var_1[var_1["Employee"]=="value_1"]["Salary"])');
    expect(p.program).toContain("print(var_1[var_1['Email'] == 'value_2'])");
    expect(p.program).toContain('var_2 = "value_3"');
    expect(p.columns).toEqual(['Employee', 'Salary', 'Email']);
    expect(p.values).toBe(5);
    expect(p.dataReasons).toEqual([]);
  });

  it('keeps library option words given to a function, format strings and file placeholders', () => {
    const code = 'm = df.merge(t, on="Region", how="left")\ns = m.groupby("Region").agg({"Amount": "sum"})\nd = pd.to_datetime(m["Date"], format="%Y-%m-%d", errors="coerce")\nprint(f"{x:,.2f}")\nplt.savefig("chart.png")\nx = pd.read_csv("input_1.csv")';
    const files = [{ name: 'a.csv', text: 'Region,Amount,Date\nNorth,1,2024-01-01\n' }];
    expect(SS.maskValues(code, files)).toEqual({
      program: 'var_1 = df.merge(t, on="Region", how="left")\nvar_2 = var_1.groupby("Region").agg({"Amount": "sum"})\nvar_3 = pd.to_datetime(var_1["Date"], format="%Y-%m-%d", errors="coerce")\nprint(f"{var_4:,.2f}")\nplt.savefig("file_1.png")\nvar_4 = pd.read_csv("input_1.csv")',
      values: 1, renamed: 4, unclear: false,
    });
    expect(SS.maskValues('print(", ".join(a), sep="\\n")\nprint("{:,.2f} {0:>10}".format(v))', []).program).toBe('print(", ".join(a), sep="\\n")\nprint("{:,.2f} {0:>10}".format(v))');
  });

  it('takes out the same text everywhere it appears, so the program still works', () => {
    const p = SS.maskValues('m["Gap total"] = m["Amount"] - 1\nm.plot(y="Gap total")', [{ name: 'a.csv', text: 'Amount\n1\n' }]);
    expect(p.program).toBe('m["value_1"] = m["Amount"] - 1\nm.plot(y="value_1")');
  });

  it('takes out a code word that is a value in the attached data, or that is not given to a function', () => {
    expect(SS.maskValues('df[df["Region"] == "north"]', [{ name: 'a.csv', text: 'Region\nnorth\n' }]).program).toBe('df[df["Region"] == "value_1"]');
    expect(SS.maskValues('who = "omar"', []).program).toBe('var_1 = "value_1"');
    expect(SS.maskValues('df["Region"].eq("left")', [{ name: 'a.csv', text: 'Region\nleft\n' }]).program).toBe('df["Region"].eq("value_1")');
    expect(SS.maskValues('side = "left"', []).program).toBe('var_1 = "value_1"');
    expect(SS.maskValues('df.query("omar")', [{ name: 'a.csv', text: 'Name\nomar\n' }]).program).toBe('df.query("value_1")');
  });

  it('takes out a column name that looks like data', () => {
    const p = SS.prepare('print(df["owner@example.com"])', [{ name: 'a.csv', text: 'owner@example.com,Amount\n1,2\n' }]);
    expect(p.program).toBe('print(df["value_1"])');
    expect(p.columns).toEqual([]);
  });
});

describe('what the second review found', () => {
  const STAFF = [{ name: 'staff.csv', text: 'Employee,Salary\nFatima Saleh,5100\n' }];
  const mask = (code, files = STAFF) => SS.maskValues(code, files).program;

  it('takes out a lower-case value whether or not it is in the attached data', () => {
    expect(mask('print(df[df["Employee"].eq("omar")])')).toBe('print(df[df["Employee"].eq("value_1")])');
    expect(mask('df["Employee"].str.contains("fatima.saleh", case=False)')).toBe('df["Employee"].str.contains("value_1", case=False)');
    expect(mask('df.assign(manager="omar")')).toBe('df.assign(manager="value_1")');
  });

  it('takes out every number of four or more digits, round or not, and keeps smaller ones', () => {
    const p = SS.prepare('big = df[df["Salary"] > 90000]\nprint(big.head(10), 1_500_000, 2024, 40917, 1234.5, 1e6, 0x1F4A)\nplt.savefig("c.png", dpi=150)\nr = 0.05 * 100 + .5', STAFF);
    expect(p.program).toBe('var_1 = df[df["Salary"] > number_1]\nprint(var_1.head(10), number_2, number_3, number_4, number_5, number_6, number_7)\nplt.savefig("file_1.png", dpi=150)\nvar_2 = 0.05 * 100 + .5');
    expect(p.dataReasons).toEqual([]);
    expect(mask('a = 90000\nb = a + 90000')).toBe('var_1 = number_1\nvar_2 = var_1 + number_1');
  });

  it('takes out a run of five or more digits inside a name it keeps, and leaves shorter runs', () => {
    expect(mask('print(df.emp_55123.sum(), df.assign(emp_55123=1), report_55123(df))\nprint(df.q_2024)'))
      .toBe('print(df.emp_number_1.sum(), df.assign(emp_number_1=1), report_number_1(df))\nprint(df.q_2024)');
    expect(mask('print(df.id55123, 55123)')).toBe('print(df.idnumber_1, number_1)');
    expect(mask('df.query("Salary.emp_55123 > @lim_55123 and emp_55123 > 1")')).toBe('df.query("Salary.emp_number_1 > @lim_number_1 and value_1 > 1")');
    expect(mask('print(f"{df.emp_55123.sum()}")')).toBe('print(f"{df.emp_number_1.sum()}")');
    const p = SS.prepare('import pandas as pd\ndf = pd.read_csv("a.csv")\nprint(df.emp_55123.sum())', [{ name: 'a.csv', text: 'emp_55123,Amount\n1,2\n' }]);
    expect(p.program).not.toContain('55123');
    expect(mask(mask('print(df.emp_55123)'))).toBe('print(df.emp_number_1)');
  });

  it('replaces the variable names the program sets, and leaves library names, attributes and keywords alone', () => {
    expect(mask('import pandas as pd\nfatima_saleh = df[df["Employee"] == "Fatima Saleh"]\nprint(fatima_saleh["Salary"].sum(), pd.isna(fatima_saleh))'))
      .toBe('import pandas as pd\nvar_1 = df[df["Employee"] == "value_1"]\nprint(var_1["Salary"].sum(), pd.isna(var_1))');
    expect(mask('for omar, row in df.iterrows():\n    saleh_total = row["Salary"]\nwith open("o.txt", "w") as fatima:\n    fatima.write(str(saleh_total))\nout = [omar_row for omar_row in rows if (n := len(omar_row))]'))
      .toBe('for var_1, var_2 in df.iterrows():\n    var_3 = var_2["Salary"]\nwith open("file_1.txt", "w") as var_4:\n    var_4.write(str(var_3))\nvar_5 = [var_6 for var_6 in rows if (var_7 := len(var_6))]');
    expect(mask('فاطمة = df["Salary"].sum()\nprint(فاطمة)')).toBe('var_1 = df["Salary"].sum()\nprint(var_1)');
    expect(mask('total = df.total.sum()\nprint(total)')).toBe('total = df.total.sum()\nprint(total)');
    expect(mask('def bonus(rate=2):\n    return rate * 3\nrate = 5\nprint(bonus(rate=rate))')).toBe('def bonus(rate=2):\n    return rate * 3\nrate = 5\nprint(bonus(rate=rate))');
    expect(mask('f = 3\nprint(f"{f}")\nvar_1 = 2')).toBe('var_2 = 3\nprint(f"{var_2}")\nvar_1 = 2');
  });

  it('keeps the code inside an f-string and takes out only its text', () => {
    expect(mask('print(f"{df.Salary.sum()} total for Fatima")')).toBe('print(f"{df.Salary.sum()} value_1")');
    expect(mask('n = 5\nprint(f"Rows: {n:>10,} of {len(df)!r} ({n / 90000:.1%})")')).toBe('var_1 = 5\nprint(f"value_1 {var_1:>10,} value_2 {len(df)!r} ({var_1 / number_1:.1%})")');
    expect(mask("print(f\"{df[df['Employee'] == 'Fatima Saleh']['Salary'].sum()}\")")).toBe("print(f\"{df[df['Employee'] == 'value_1']['Salary'].sum()}\")");
    expect(mask('print(f"{d:%Y-%m-%d} {{x}}")')).toBe('print(f"{d:%Y-%m-%d} value_1")');
    expect(mask('print(f"{d:%d of %B for Fatima}")')).toBe('print(f"value_1")');
  });

  it('keeps the code inside a query string and takes out its values', () => {
    expect(mask('limit = 5000\nx = df.query("Salary > @limit and Employee == \'omar\' and gap > 90000")\ndf["gap"] = 1'))
      .toBe('var_1 = number_1\nvar_2 = df.query("Salary > @var_1 and Employee == \'value_1\' and value_2 > number_2")\ndf["value_2"] = 1');
    expect(mask('df.query("`Fatima Saleh` > 3 and `Salary` > 3")')).toBe('df.query("`value_1` > 3 and `Salary` > 3")');
    expect(mask('df.query("Employee == \\"omar\\"")')).toBe('df.query("value_1")');
  });

  it('does not keep a program whose text it cannot tell apart from its code', () => {
    const p = SS.prepare('print(f"{d["Fatima Saleh"]}")', STAFF);
    expect(p.dataReasons).toEqual(['unclear']);
    expect(SS.prepare('x = "abc\ny = 2', STAFF).dataReasons).toEqual(['unclear']);
  });

  it('takes out text in any script, and a format string that has words', () => {
    expect(mask('print("فاطمة صالح")')).toBe('print("value_1")');
    expect(mask('print("{fatima saleh}".format(1))')).toBe('print("value_1".format(1))');
    expect(mask('x = b"omar"')).toBe('var_1 = b"value_1"');
  });

  it('removes direction-override and other invisible direction characters, and leaves Arabic text alone', () => {
    const hidden = '‪‫‬‭‮⁦⁧⁨⁩‎‏';
    expect(SS.plain(`a${hidden}b`)).toBe('ab');
    expect(SS.plain('مجموع الرواتب‌ ها')).toBe('مجموع الرواتب‌ ها');
    const files = [{ name: 'a.csv', text: 'Sal‮ary,المبلغ\n1,2\n' }];
    const p = SS.prepare('print(df["Sal‮ary"].sum())  ⁦\nprint(df["المبلغ"].sum())', files);
    expect(p.program).toBe('print(df["Salary"].sum())\nprint(df["المبلغ"].sum())');
    expect(p.columns).toEqual(['Salary', 'المبلغ']);
    expect(p.program).not.toMatch(/[‎‏‪-‮⁦-⁩]/);
  });

  it('masking a masked program again changes nothing', () => {
    const once = mask('fatima = df[df["Employee"] == "Fatima Saleh"]\nprint(fatima[fatima["Salary"] > 90000], f"{fatima.shape} rows")\nfatima.to_excel("fatima.xlsx")');
    expect(once).toBe('var_1 = df[df["Employee"] == "value_1"]\nprint(var_1[var_1["Salary"] > number_1], f"{var_1.shape} value_2")\nvar_1.to_excel("file_1.xlsx")');
    expect(mask(once)).toBe(once);
  });

  it('tells the analyst that text and numbers were taken out', () => {
    expect(SS.programNote('x = df[df["Salary"] > number_1]', [])).toMatch(/numbers of four or more digits as number_1/);
    expect(SS.programNote('print(1)', [])).not.toMatch(/taken out/);
  });
});

describe('the hash', () => {
  it('tells apart programs that differ only in indentation', () => {
    const a = 'for r in rows:\n    if r:\n        print(r)\n    print(1)';
    const b = 'for r in rows:\n    if r:\n        print(r)\n        print(1)';
    expect(SS.hashOf(a)).not.toBe(SS.hashOf(b));
    expect(SS.hashOf(`${a}   \n\n`)).toBe(SS.hashOf(a));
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

  it('writes a file name safely into the string it goes in', () => {
    expect(SS.bind("pd.read_csv('input_1.csv')", [{ name: "O'Brien.csv" }])).toBe("pd.read_csv('O\\'Brien.csv')");
    expect(SS.bind('pd.read_csv("input_1.csv")', [{ name: 'a"b\\c.csv' }])).toBe('pd.read_csv("a\\"b\\\\c.csv")');
    expect(SS.bind('open("input_1.txt")', [{ name: 'x\ny.txt' }])).toBe('open("x\\x0ay.txt")');
    expect(SS.bind('print(f"{n} rows in input_1.csv")', [{ name: 'q{1}.csv' }])).toBe('print(f"{n} rows in q{{1}}.csv")');
    expect(SS.bind("pd.read_csv(r'input_1.csv')", [{ name: "O'Brien.csv" }])).toBe("pd.read_csv(r'input_1.csv')");
    expect(SS.bind("pd.read_csv(r'input_1.csv')", [{ name: 'plain.csv' }])).toBe("pd.read_csv(r'plain.csv')");
    expect(SS.bind('x = input_1.csv', [{ name: 'a.csv' }])).toBe('x = input_1.csv');
  });

  it('tells the analyst the program runs first, and when files are missing', () => {
    expect(SS.programNote('')).toBe('');
    const p = SS.prepare(PROGRAM, FILES).program;
    expect(SS.programNote(p, [{ name: 'a.csv' }, { name: 'b.csv' }])).toMatch(/APPROVED PROGRAM.*first run_python call/);
    expect(SS.programNote(p, [{ name: 'a.csv' }, { name: 'b.csv' }])).not.toMatch(/missing/);
    expect(SS.programNote(p, [{ name: 'a.csv' }])).toMatch(/input_2\): say what is missing/);
  });
});
