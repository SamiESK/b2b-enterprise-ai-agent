import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// A company's monthly spending line for its own AI keys (ADR 0037, addendum
// 2026-11-06, phase 2). The owner's word: it "should warn". The page's: "A
// monthly spending line for your keys. Reaching it warns admins; nobody's AI
// stops." These pin when the emails go, to whom, how often, and what they say;
// company-ai-settings-db.test.js runs the sweep against a real Postgres.

const B = require('../companyBudget');
const { budgetEmail } = require('../companyEmails');

const CO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
const CO2 = '2b3d0e8a-6c1f-4b8e-9a51-0f7a3c2d4e11';

describe('the month and when it resets', () => {
  it('a UTC month, and the first of the next one', () => {
    expect(B.monthKey(new Date('2026-11-30T23:59:59Z'))).toBe('2026-11');
    expect(B.monthKey(new Date('2026-12-01T00:00:00Z'))).toBe('2026-12');
    expect(B.resetsOn(new Date('2026-11-06T10:00:00Z'))).toBe('2026-12-01');
    expect(B.resetsOn(new Date('2026-12-15T10:00:00Z'))).toBe('2027-01-01');
  });
});

describe('what an admin may set (cleanBudget)', () => {
  it('a limit in dollars, or none; email at 50%, 80% (the default) or only at the limit', () => {
    expect(B.cleanBudget({ limitUsd: '$1,500' })).toEqual({ limitUsd: 1500, warnPct: 80 });
    expect(B.cleanBudget({ limitUsd: 99.999, warnPct: 50 })).toEqual({ limitUsd: 100, warnPct: 50 });
    expect(B.cleanBudget({ limitUsd: '', warnPct: 100 })).toEqual({ limitUsd: null, warnPct: 100 });
    expect(B.cleanBudget({ limitUsd: null })).toEqual({ limitUsd: null, warnPct: 80 });
  });

  it('anything else is refused with a sentence an admin can act on', () => {
    for (const limitUsd of [0, -5, 'lots', 2_000_000]) {
      expect(() => B.cleanBudget({ limitUsd }), String(limitUsd)).toThrow(expect.objectContaining({ status: 400, code: 'bad_limit' }));
    }
    for (const warnPct of [0, 70, 'eighty', 120]) {
      expect(() => B.cleanBudget({ limitUsd: 10, warnPct }), String(warnPct)).toThrow(expect.objectContaining({ status: 400, code: 'bad_warn' }));
    }
    for (const m of Object.values(B.MESSAGES)) expect(m).not.toMatch(/quick\s?mind/i);
  });
});

describe('which email is due (due, pure)', () => {
  const base = { limitUsd: 100, warnPct: 80, notifiedMonth: null, notifiedPct: null, month: '2026-11' };
  const at = (spentUsd, o = {}) => B.due({ ...base, spentUsd, ...o });

  it('nothing without a limit, nothing under the line', () => {
    expect(at(500, { limitUsd: null })).toBe(null);
    expect(at(79.99)).toBe(null);
  });

  it('the warning line once, then the limit once, then nothing more this month', () => {
    expect(at(80)).toBe(80);
    expect(at(95, { notifiedMonth: '2026-11', notifiedPct: 80 })).toBe(null);
    expect(at(100, { notifiedMonth: '2026-11', notifiedPct: 80 })).toBe(100);
    expect(at(250, { notifiedMonth: '2026-11', notifiedPct: 100 })).toBe(null);
  });

  it('past both in one hour: the limit\'s email alone', () => {
    expect(at(140)).toBe(100);
  });

  it('last month\'s email does not count this month', () => {
    expect(at(85, { notifiedMonth: '2026-10', notifiedPct: 100 })).toBe(80);
  });

  it('"only at the limit" sends no warning; 50% warns at half', () => {
    expect(at(99, { warnPct: 100 })).toBe(null);
    expect(at(100, { warnPct: 100 })).toBe(100);
    expect(at(50, { warnPct: 50 })).toBe(50);
    expect(at(60, { warnPct: 50, notifiedMonth: '2026-11', notifiedPct: 50 })).toBe(null);
  });
});

describe('the email (in the company\'s name)', () => {
  const company = { id: CO, name: 'GOFSCO', logoHash: 'abc123' };

  it('says what was spent, that nothing stopped, when it resets and where to change it', () => {
    const warn = budgetEmail({ company, to: 'a@gofsco.com', pct: 80, spentUsd: 82.5, limitUsd: 100, resetsOn: '2026-12-01', apiBase: 'https://api.example.com' });
    expect(warn).toMatchObject({ to: 'a@gofsco.com', fromName: 'GOFSCO', subject: "GOFSCO has used 80% of this month's AI spending limit" });
    expect(warn.text).toBe("Your organization's AI has spent $82.50 of the $100.00 limit you set for this month.\n\nNobody's AI has stopped: the limit only warns. It resets on 2026-12-01. You can change the limit, or the models your organization uses, in Admin › AI models & keys.");
    const limit = budgetEmail({ company, to: 'a@gofsco.com', pct: 100, spentUsd: 101, limitUsd: 100, resetsOn: '2026-12-01' });
    expect(limit.subject).toBe("GOFSCO has reached this month's AI spending limit");
    expect(limit.text).toMatch(/^Your organization's AI has spent \$101\.00 this month, reaching the \$100\.00 limit you set\./);
    expect(limit.html).toContain('Monthly AI limit reached');
  });

  it('never names QuickMind, a provider or a model', () => {
    for (const pct of [50, 80, 100]) {
      const e = budgetEmail({ company, to: 'a@gofsco.com', pct, spentUsd: 1, limitUsd: 2, resetsOn: '2026-12-01', apiBase: 'https://api.example.com' });
      for (const part of [e.subject, e.text, e.html, e.fromName]) {
        expect(part).not.toMatch(/quick\s?mind|OpenRouter|Anthropic|OpenAI|Claude|GPT|Gemini/i);
      }
    }
  });
});

// A database that holds company_ai_settings rows and admins, as the sweep reads them.
function fakeDb({ companies, admins }) {
  const updates = [];
  return {
    updates,
    db: {
      query: async (sql, params = []) => {
        if (/FROM company_ai_settings s JOIN companies c/.test(sql)) {
          return { rows: companies.filter((c) => c.budget_usd != null).map((c) => ({ ...c })) };
        }
        if (/FROM company_members m JOIN users u/.test(sql)) {
          expect(sql).toMatch(/m\.role = 'admin'/);
          return { rows: (admins[params[0]] || []).map((email) => ({ email })) };
        }
        if (/UPDATE company_ai_settings SET budget_notified_month = \$2, budget_notified_pct = \$3 WHERE company_id = \$1/.test(sql)) {
          updates.push(params);
          const c = companies.find((x) => x.company_id === params[0]);
          c.budget_notified_month = params[1]; c.budget_notified_pct = params[2];
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
      },
    },
  };
}

describe('the hourly sweep', () => {
  const NOV = new Date('2026-11-20T15:00:00Z');
  const companyRow = (id, name, o = {}) => ({ company_id: id, name, logo_hash: null, budget_usd: '100.00', budget_warn_pct: 80, budget_notified_month: null, budget_notified_pct: null, ...o });

  it('emails each admin once at the warning line and once at the limit; members are never emailed', async () => {
    const companies = [companyRow(CO, 'GOFSCO'), companyRow(CO2, 'MODHS')];
    const { db, updates } = fakeDb({ companies, admins: { [CO]: ['jordan@gofsco.com', 'sam@gofsco.com'], [CO2]: ['ops@modhs.org'] } });
    const spend = { [CO]: 85, [CO2]: 10 };
    const mail = [];
    const opts = { db, now: NOV, sendMail: async (m) => { mail.push(m); return { ok: true }; }, spendFor: async (id) => ({ costUsd: spend[id], calls: 3 }), apiBase: 'https://api.example.com' };

    expect(await B.sweep(opts)).toBe(2);
    expect(mail.map((m) => [m.to, m.subject])).toEqual([
      ['jordan@gofsco.com', "GOFSCO has used 80% of this month's AI spending limit"],
      ['sam@gofsco.com', "GOFSCO has used 80% of this month's AI spending limit"],
    ]);
    expect(updates).toEqual([[CO, '2026-11', 80]]);

    // The next hour: nothing new to say.
    mail.length = 0;
    expect(await B.sweep(opts)).toBe(0);
    expect(mail).toEqual([]);

    // Past the limit: one more email each.
    spend[CO] = 104.2;
    expect(await B.sweep(opts)).toBe(2);
    expect(mail.map((m) => m.subject)).toEqual(["GOFSCO has reached this month's AI spending limit", "GOFSCO has reached this month's AI spending limit"]);
    expect(mail[0].text).toContain('$104.20');

    // A new month starts the lines afresh.
    mail.length = 0;
    spend[CO] = 81;
    expect(await B.sweep({ ...opts, now: new Date('2026-12-02T09:00:00Z') })).toBe(2);
    expect(mail[0].subject).toMatch(/80%/);
    expect(mail[0].text).toContain('resets on 2027-01-01');
  });

  it('a mail outage that refused every email tries again next hour; one bad address does not repeat it to the others', async () => {
    const companies = [companyRow(CO, 'GOFSCO')];
    const { db, updates } = fakeDb({ companies, admins: { [CO]: ['jordan@gofsco.com', 'bad@gofsco.com'] } });
    let down = true;
    const sendMail = async (m) => (down || m.to === 'bad@gofsco.com' ? { ok: false, error: 'refused' } : { ok: true });
    const opts = { db, now: NOV, sendMail, spendFor: async () => ({ costUsd: 90, calls: 1 }) };
    expect(await B.sweep(opts)).toBe(0);
    expect(updates).toEqual([]);                       // not marked as told
    down = false;
    expect(await B.sweep(opts)).toBe(1);
    expect(updates).toEqual([[CO, '2026-11', 80]]);
    expect(await B.sweep(opts)).toBe(0);               // the bad address is not retried every hour
  });

  it('a company that fails is logged and the rest go on; a database that fails sends nothing and never throws', async () => {
    const companies = [companyRow(CO, 'GOFSCO'), companyRow(CO2, 'MODHS')];
    const { db } = fakeDb({ companies, admins: { [CO]: ['jordan@gofsco.com'], [CO2]: ['ops@modhs.org'] } });
    const mail = [];
    const spendFor = async (id) => { if (id === CO) throw new Error('spend read failed'); return { costUsd: 120, calls: 1 }; };
    expect(await B.sweep({ db, now: NOV, spendFor, sendMail: async (m) => { mail.push(m); return { ok: true }; } })).toBe(1);
    expect(mail.map((m) => m.to)).toEqual(['ops@modhs.org']);
    await expect(B.sweep({ db: { query: async () => { throw new Error('down'); } }, now: NOV, sendMail: async () => ({ ok: true }) })).resolves.toBe(0);
  });

  it('a company with no admin left: recorded, so it is not looked at again every hour', async () => {
    const companies = [companyRow(CO, 'GOFSCO')];
    const { db, updates } = fakeDb({ companies, admins: {} });
    expect(await B.sweep({ db, now: NOV, spendFor: async () => ({ costUsd: 100, calls: 1 }), sendMail: async () => ({ ok: true }) })).toBe(0);
    expect(updates).toEqual([[CO, '2026-11', 100]]);
  });

  it('runs hourly under the job lock: two servers never send the same email twice', () => {
    const jobs = read('jobs.js');
    expect(jobs).toMatch(/_acquireJobLock\('company-budget', Math\.floor\(BUDGET_SWEEP_MS \/ 1000\) - 300\)/);
    expect(jobs).toMatch(/setInterval\(sweepCompanyBudgets, BUDGET_SWEEP_MS\)/);
    // Nothing in the request path reads the budget: it can never pause anyone's AI.
    for (const f of ['llmAuth.js', 'llmGateway.js', 'openrouterClient.js', 'aiServices.js', 'usageMeter.js', 'planGate.js', 'routes/ai.js']) {
      expect(read(f), f).not.toMatch(/companyBudget/);
    }
  });
});
