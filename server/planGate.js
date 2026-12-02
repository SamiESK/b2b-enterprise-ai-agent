'use strict';


const { pool } = require('./db');
const { getPlan } = require('./config');
const { paidByUser } = require('./llmAuth');
const logger = require('./logger');

const _CACHE_TTL_MS = 30_000;
const _planCache  = new Map();
const _usageCache = new Map();

async function getUserPlan(userId) {
  return _plan(userId, false);
}

async function getUserPlanStrict(userId) {
  return _plan(userId, true);
}

async function _plan(userId, strict) {
  if (!userId) return 'free';
  const now = Date.now();
  const c = _planCache.get(userId);
  if (c && now - c.at < _CACHE_TTL_MS) return c.plan;
  let plan;
  try {
    const { rows } = await pool.query(
      `SELECT u.plan, (cm.user_id IS NOT NULL) AS is_member,
              c.status AS c_status, c.seats AS c_seats, c.starts_at AS c_starts_at, c.ends_at AS c_ends_at
         FROM users u
         LEFT JOIN company_members cm ON cm.user_id = u.id
         LEFT JOIN companies c ON c.id = cm.company_id
        WHERE u.id = $1`,
      [userId]
    );
    const r = rows[0];
    if (r && r.is_member) {
      const { licenseState } = require('./enterpriseLicense');
      plan = licenseState({ status: r.c_status, seats: r.c_seats, starts_at: r.c_starts_at, ends_at: r.c_ends_at }).ok ? 'enterprise' : 'free';
    } else {
      plan = (r && r.plan) || 'free';
    }
  } catch (e) {
    if (strict) throw e;
    logger.warn('plan', `getUserPlan read failed (defaulting free): ${e.message}`);
    return 'free';
  }
  if (_planCache.size > 10_000) _planCache.clear();
  _planCache.set(userId, { at: now, plan });
  return plan;
}

async function _todayUsage(userId) {
  const now = Date.now();
  const c = _usageCache.get(userId);
  if (c && now - c.at < _CACHE_TTL_MS) return c;
  let row = { aiRequests: 0, dictationSeconds: 0, meetingCount: 0 };
  try {
    const { rows } = await pool.query(
      `SELECT
         COALESCE((SELECT COUNT(*) FROM usage_transactions
                   WHERE user_id = $1 AND kind IN ('command','quickdot','task')
                     AND created_at >= CURRENT_DATE), 0)                              AS ai_requests,
         COALESCE((SELECT SUM(stt_seconds) FROM usage_events
                   WHERE user_id = $1 AND kind = 'stt' AND endpoint = 'transcribe'
                     AND created_at >= CURRENT_DATE), 0)                              AS dictation_seconds,
         COALESCE((SELECT COUNT(*) FROM meetings
                   WHERE user_id = $1 AND started_at >= CURRENT_DATE), 0)             AS meeting_count`,
      [userId]
    );
    const r = rows[0] || {};
    row = {
      aiRequests:       Number(r.ai_requests || 0),
      dictationSeconds: Number(r.dictation_seconds || 0),
      meetingCount:     Number(r.meeting_count || 0),
    };
  } catch (e) {
    logger.warn('plan', `usage read failed (refusing request): ${e.message}`);
    return { ...row, unavailable: true };
  }
  row.at = now;
  if (_usageCache.size > 10_000) _usageCache.clear();
  _usageCache.set(userId, row);
  return row;
}

function bustPlan(userId) { _planCache.delete(userId); }
function bustAllPlans() { _planCache.clear(); }
function bustUsage(userId) { _usageCache.delete(userId); _premCache.delete(userId); }

async function checkPlanLimit(userId, kind) {
  if (!userId) return { ok: true };
  const planName = await getUserPlan(userId);
  const plan = getPlan(planName);
  const _deny = (ret) => {
    try { require('./analytics').track(userId, 'plan_limit_hit', { kind, code: ret.code, plan: planName || 'free', $set: { plan: planName || 'free' } }); } catch {}
    return ret;
  };

  const visible =
    kind === 'ai'        ? plan.dailyAiCommands   :
    kind === 'dictation' ? plan.dailyDictationMin :
    kind === 'meeting'   ? plan.meetingsPerDay    : null;
  const fair =
    kind === 'ai'        ? plan.fairUseAiCommands   :
    kind === 'dictation' ? plan.fairUseDictationMin :
    kind === 'meeting'   ? plan.fairUseMeetings     : null;
  const limit = visible != null ? visible : fair;
  if (limit == null) return { ok: true };
  const isFairUse = visible == null;

  const u = await _todayUsage(userId);
  if (u.unavailable) {
    return { ok: false, code: 'usage_unavailable', reason: "We couldn't check your usage just now. Try again in a moment." };
  }
  const usedNow =
    kind === 'ai'        ? u.aiRequests            :
    kind === 'dictation' ? u.dictationSeconds / 60 :
    kind === 'meeting'   ? u.meetingCount          : 0;
  if (usedNow < limit) return { ok: true };

  if (isFairUse) {
    const noun = kind === 'ai' ? 'AI commands' : kind === 'dictation' ? 'dictation minutes' : 'meetings';
    return _deny({ ok: false, code: `fair_use_${kind}`,
      reason: `You've hit today's fair-use limit for ${noun}. It resets at midnight UTC — reach out if you genuinely need more.` });
  }
  if (kind === 'ai') return _deny({ ok: false, code: 'plan_limit_ai',
    reason: `You've used all ${limit} free AI commands for today. Upgrade to Pro for unlimited — or come back tomorrow (resets at midnight UTC).` });
  if (kind === 'dictation') return _deny({ ok: false, code: 'plan_limit_dictation',
    reason: `You've used your ${limit} free dictation minutes for today. Upgrade to Pro for unlimited — or come back tomorrow (resets at midnight UTC).` });
  return _deny({ ok: false, code: 'plan_limit_meeting',
    reason: `Free plan is limited to ${limit} meeting per day (10 min max). Upgrade to Pro for unlimited meetings.` });
}

const _premCache = new Map();
async function creditsUsedThisMonth(userId) {
  return (await _premiumUsage(userId)).used;
}


async function currentPeriodEnd(userId) {
  const nextMonth = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)); };
  if (!userId) return nextMonth();
  try {
    const { rows } = await pool.query(
      `SELECT period_end FROM billing_periods WHERE user_id = $1 ORDER BY period_start DESC LIMIT 1`, [userId]);
    const r = rows[0];
    if (r && new Date(r.period_end) > new Date()) return new Date(r.period_end);
  } catch (e) { logger.warn('plan', `currentPeriodEnd read failed (calendar fallback): ${e.message}`); }
  return nextMonth();
}

function _calendarMonthStart() {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

async function currentPeriodStart(userId) {
  if (!userId) return _calendarMonthStart();
  try {
    const { rows } = await pool.query(
      `SELECT period_start, period_end FROM billing_periods
       WHERE user_id = $1 ORDER BY period_start DESC LIMIT 1`,
      [userId]
    );
    const r = rows[0];
    if (r && new Date(r.period_end) > new Date()) return new Date(r.period_start);
  } catch (e) { logger.warn('plan', `currentPeriodStart read failed (calendar-month fallback): ${e.message}`); }
  return _calendarMonthStart();
}

/**
 * Overflow (usage beyond the pool) from every PAST period, combining two
 * sources so nothing before a user's first real billing_periods row is lost:
 *   - periods we have exact boundaries + the plan active then for (JOINed
 *     against usage_events directly, correct even across a plan change), and
 *   - anything OLDER than that (a user's whole history, if they have no
 *     billing_periods rows at all), bucketed by calendar month against their
 *     CURRENT plan's pool — the same approximation this replaces, now scoped
 *     to only the sliver of history real boundaries don't cover. Top-ups
 *     require an existing paid plan (routes/billing.js), so this sliver is
 *     only ever populated during the rollout transition for a subscriber who
 *     predates billing_periods, not an ongoing case for new users.
 */
async function _pastPeriodOverflow(userId, periodStart) {
  let overflow = 0;
  let earliestReal = null;
  try {
    const { rows } = await pool.query(
      `SELECT bp.plan, bp.period_start, COALESCE(SUM(ue.credits), 0) AS used
       FROM billing_periods bp
       LEFT JOIN usage_events ue
         ON ue.user_id = bp.user_id AND ue.is_premium = true
        AND ue.created_at >= bp.period_start AND ue.created_at < bp.period_end
       WHERE bp.user_id = $1 AND bp.period_start < $2
       GROUP BY bp.id, bp.plan, bp.period_start
       ORDER BY bp.period_start ASC`,
      [userId, periodStart]
    );
    for (const r of rows) {
      if (earliestReal === null) earliestReal = r.period_start;
      overflow += Math.max(0, Number(r.used) - (getPlan(r.plan).monthlyPremiumCredits || 0));
    }
  } catch (e) { logger.warn('plan', `billing-period overflow read failed: ${e.message}`); throw e; }

  const before = earliestReal || periodStart;
  try {
    const plan = getPlan(await getUserPlan(userId));
    const o = await pool.query(
      `SELECT COALESCE(SUM(GREATEST(m.used - $2, 0)), 0) AS overflow FROM (
         SELECT date_trunc('month', created_at) AS mo, SUM(credits) AS used
         FROM usage_events
         WHERE user_id = $1 AND is_premium = true AND created_at < $3
         GROUP BY 1) m`,
      [userId, plan.monthlyPremiumCredits || 0, before]
    );
    overflow += Number(o.rows[0]?.overflow || 0);
  } catch (e) { logger.warn('plan', `pre-history overflow read failed: ${e.message}`); throw e; }
  return overflow;
}

async function _premiumUsage(userId) {
  if (!userId) return { used: 0, topup: 0, overflowBefore: 0 };
  const now = Date.now();
  const c = _premCache.get(userId);
  if (c && now - c.at < _CACHE_TTL_MS) return c;
  let row = { at: now, used: 0, topup: 0, overflowBefore: 0 };
  try {
    const periodStart = await currentPeriodStart(userId);
    const { rows } = await pool.query(
      `SELECT COALESCE(SUM(credits), 0) AS used FROM usage_events
       WHERE user_id = $1 AND is_premium = true AND created_at >= $2`,
      [userId, periodStart]
    );
    row.used = Number(rows[0]?.used || 0);
    const t = await pool.query('SELECT COALESCE(SUM(credits), 0) AS topup FROM credit_topups WHERE user_id = $1', [userId]);
    row.topup = Number(t.rows[0]?.topup || 0);
    if (row.topup > 0) row.overflowBefore = await _pastPeriodOverflow(userId, periodStart);
  } catch (e) {
    logger.warn('plan', `premium usage read failed (premium off for this request): ${e.message}`);
    return { used: 0, topup: 0, overflowBefore: 0, unavailable: true };
  }
  if (_premCache.size > 10_000) _premCache.clear();
  _premCache.set(userId, row);
  return row;
}

async function premiumAllowance(userId, planNameOrObj) {
  const plan = typeof planNameOrObj === 'string' ? getPlan(planNameOrObj) : (planNameOrObj || getPlan('free'));
  const pool_ = plan.monthlyPremiumCredits || 0;
  const u = await _premiumUsage(userId);
  const topupIn = Math.max(0, u.topup - u.overflowBefore);
  const topupBalance = Math.max(0, topupIn - Math.max(0, u.used - pool_));
  const out = { pool: pool_, used: u.used, topupBalance, topupIn, available: pool_ + topupIn };
  if (u.unavailable) out.unavailable = true;
  return out;
}

async function allowPremium(userId, planNameOrObj) {
  if (paidByUser()) return true;
  const plan = typeof planNameOrObj === 'string' ? getPlan(planNameOrObj) : (planNameOrObj || getPlan('free'));
  if (!plan.premiumModels) return false;
  if ((plan.monthlyPremiumCredits || 0) <= 0) return true;
  const a = await premiumAllowance(userId, plan);
  if (a.unavailable) return false;
  return a.used < a.available;
}

function checkResourceLimit(planName, resource, currentCount) {
  const plan = getPlan(planName);
  const limit =
    resource === 'dictionary' ? plan.maxDictionaries :
    resource === 'rule'       ? plan.maxRules :
    resource === 'quickdot'   ? plan.maxQuickdotPrompts : null;
  if (limit == null) return { ok: true };
  if (currentCount >= limit) {
    const label = resource === 'quickdot' ? 'QuickDot prompts'
      : resource === 'dictionary' ? 'dictionary words' : 'rules';
    return { ok: false, code: `plan_limit_${resource}`,
      reason: `Free plan is limited to ${limit} ${label}. Upgrade to Pro for unlimited.` };
  }
  return { ok: true };
}

module.exports = {
  getUserPlan, checkPlanLimit, checkResourceLimit,
  allowPremium, creditsUsedThisMonth, premiumAllowance, currentPeriodStart, currentPeriodEnd,
  getUserPlanStrict, bustPlan, bustAllPlans, bustUsage, _todayUsage,
};
