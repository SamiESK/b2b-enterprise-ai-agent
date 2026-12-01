'use strict';

/**
 * companyBudget.js — a company's monthly spending line for its own AI keys
 * (ADR 0037, addendum 2026-11-06, phase 2).
 *
 * It only WARNS. When this month's spend on the company's keys reaches the
 * admins' warning line (50%, 80%, or only at the limit) every admin gets one
 * email; at the limit, one more. Nothing pauses and no request is refused:
 * "Reaching it warns admins; nobody's AI stops." The spend is the estimate
 * the company's usage rows carry (companyAiKey.spendThisMonth, list prices);
 * the provider's bill is the real figure. AI included with the license costs
 * the company nothing and is not counted.
 *
 * The hourly sweep (jobs.js) sends the emails, once per line per month
 * (budget_notified_month / budget_notified_pct). The admins' page reads the
 * same numbers live. Every sentence here reaches a company's admin, so none
 * names QuickMind.
 */

const { pool } = require('./db');
const logger = require('./logger');

const WARN_CHOICES = Object.freeze([50, 80, 100]);
const MAX_LIMIT_USD = 1000000;

const MESSAGES = {
  not_found: 'No such organization.',
  bad_limit: 'Enter a monthly limit in dollars, or leave it empty for none.',
  bad_warn: 'Choose when admins are emailed: at 50%, at 80%, or only at the limit.',
};

function httpError(status, code) {
  return Object.assign(new Error(MESSAGES[code]), { status, code });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function _id(companyId) {
  const id = String(companyId == null ? '' : companyId).trim();
  if (!UUID_RE.test(id)) throw httpError(404, 'not_found');
  return id.toLowerCase();
}

/** 'YYYY-MM' of `d`, in UTC (the month the spend is summed over). */
function monthKey(d = new Date()) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** The first day of the next month, 'YYYY-MM-DD' (when the line resets). */
function resetsOn(d = new Date()) {
  const n = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  return n.toISOString().slice(0, 10);
}

/** What an admin may send: a limit in dollars (empty/null: none) and when to warn. */
function cleanBudget(body) {
  const b = body && typeof body === 'object' ? body : {};
  let limitUsd = null;
  if (b.limitUsd !== null && b.limitUsd !== undefined && b.limitUsd !== '') {
    const n = typeof b.limitUsd === 'number' ? b.limitUsd : Number(String(b.limitUsd).replace(/[$,\s]/g, ''));
    if (!Number.isFinite(n) || n <= 0 || n > MAX_LIMIT_USD) throw httpError(400, 'bad_limit');
    limitUsd = Math.round(n * 100) / 100;
  }
  const warnPct = b.warnPct === undefined ? 80 : Number(b.warnPct);
  if (!WARN_CHOICES.includes(warnPct)) throw httpError(400, 'bad_warn');
  return { limitUsd, warnPct };
}

/**
 * Pure: which line to email about now, or null. `notifiedPct` counts only in
 * the month it was sent in. The limit's own email comes even when the warning
 * line was crossed in the same hour.
 */
function due({ limitUsd, warnPct, spentUsd, notifiedMonth, notifiedPct, month }) {
  if (!limitUsd) return null;
  const sent = notifiedMonth === month ? (Number(notifiedPct) || 0) : 0;
  if (spentUsd >= limitUsd && sent < 100) return 100;
  if (warnPct < 100 && spentUsd >= (limitUsd * warnPct) / 100 && sent < warnPct) return warnPct;
  return null;
}

/** The budget as the admins' page shows it. */
async function get(companyId, { spend, now = new Date(), db = pool } = {}) {
  const id = _id(companyId);
  const { rows } = await db.query(
    'SELECT budget_usd, budget_warn_pct, budget_notified_month, budget_notified_pct FROM company_ai_settings WHERE company_id = $1',
    [id]
  );
  const r = rows[0] || {};
  const limitUsd = r.budget_usd == null ? null : Number(r.budget_usd);
  const warnPct = WARN_CHOICES.includes(Number(r.budget_warn_pct)) ? Number(r.budget_warn_pct) : 80;
  let spentUsd = null;
  try {
    spentUsd = spend ? spend.costUsd : (await require('./companyAiKey').spendThisMonth(id)).costUsd;
  } catch (e) { logger.warn('company-budget', `spend for ${id}: ${e.message}`); }
  const month = monthKey(now);
  return {
    limitUsd, warnPct, spentUsd, month, resetsOn: resetsOn(now),
    reached: limitUsd != null && spentUsd != null && spentUsd >= limitUsd,
    warned: limitUsd != null && spentUsd != null && warnPct < 100 && spentUsd >= (limitUsd * warnPct) / 100,
    notifiedPct: r.budget_notified_month === month ? (Number(r.budget_notified_pct) || 0) : 0,
  };
}

/** An admin's change. A new limit or line starts this month's emails afresh. */
async function set(companyId, body, { by = null, db = pool } = {}) {
  const id = _id(companyId);
  const b = cleanBudget(body);
  await db.query(
    `INSERT INTO company_ai_settings (company_id, budget_usd, budget_warn_pct, budget_notified_month, budget_notified_pct, updated_by, updated_at)
     VALUES ($1, $2, $3, NULL, NULL, $4, NOW())
     ON CONFLICT (company_id) DO UPDATE SET
       budget_usd = EXCLUDED.budget_usd, budget_warn_pct = EXCLUDED.budget_warn_pct,
       budget_notified_month = NULL, budget_notified_pct = NULL,
       updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [id, b.limitUsd, b.warnPct, by]
  );
  return b;
}

/**
 * The hourly sweep: every company with a limit, its spend this month, and one
 * email to each admin for a line crossed and not yet told. Never throws; a
 * company that fails is logged and the rest go on. Returns how many emails went.
 *
 * A line counts as told once ONE admin's email was accepted (or there is no
 * admin to tell): one bad address does not repeat it to the others every
 * hour, and a mail outage that refused every email tries again next hour.
 */
async function sweep({
  now = new Date(), db = pool, sendMail = require('./mailer').sendMail,
  spendFor = (id) => require('./companyAiKey').spendThisMonth(id),
  apiBase = process.env.PUBLIC_API_URL || 'https://api.tryquickmind.com',
} = {}) {
  const month = monthKey(now);
  let rows = [];
  try {
    ({ rows } = await db.query(
      `SELECT s.company_id, s.budget_usd, s.budget_warn_pct, s.budget_notified_month, s.budget_notified_pct, c.name, c.logo_hash
         FROM company_ai_settings s JOIN companies c ON c.id = s.company_id
        WHERE s.budget_usd IS NOT NULL`
    ));
  } catch (e) { logger.warn('company-budget', `sweep: ${e.message}`); return 0; }
  let sent = 0;
  const { budgetEmail } = require('./companyEmails');
  for (const r of rows) {
    try {
      const spentUsd = (await spendFor(r.company_id)).costUsd;
      const line = due({ limitUsd: Number(r.budget_usd), warnPct: Number(r.budget_warn_pct), spentUsd, notifiedMonth: r.budget_notified_month, notifiedPct: r.budget_notified_pct, month });
      if (!line) continue;
      const { rows: admins } = await db.query(
        `SELECT u.email FROM company_members m JOIN users u ON u.id = m.user_id
          WHERE m.company_id = $1 AND m.role = 'admin' AND u.email IS NOT NULL`,
        [r.company_id]
      );
      const company = { id: r.company_id, name: r.name, logoHash: r.logo_hash };
      let accepted = 0;
      for (const a of admins) {
        let res = null;
        try {
          res = await sendMail(budgetEmail({ company, to: a.email, pct: line, spentUsd, limitUsd: Number(r.budget_usd), resetsOn: resetsOn(now), apiBase }));
        } catch (e) { logger.warn('company-budget', `company ${r.company_id}: an email was not sent: ${e.message}`); }
        if (res && res.ok) accepted++;
      }
      sent += accepted;
      const what = `${line >= 100 ? 'limit reached' : `${line}% of the limit`} ($${spentUsd.toFixed(2)} of $${Number(r.budget_usd).toFixed(2)})`;
      if (admins.length && !accepted) {
        logger.warn('company-budget', `company ${r.company_id}: ${what}; no admin's email went out, trying again next hour`);
        continue;
      }
      await db.query('UPDATE company_ai_settings SET budget_notified_month = $2, budget_notified_pct = $3 WHERE company_id = $1', [r.company_id, month, line]);
      logger.info('company-budget', `company ${r.company_id}: ${what}; ${accepted} of ${admins.length} admin(s) emailed`);
    } catch (e) {
      logger.warn('company-budget', `company ${r.company_id}: ${e.message}`);
    }
  }
  return sent;
}

module.exports = { WARN_CHOICES, MESSAGES, monthKey, resetsOn, cleanBudget, due, get, set, sweep };
