'use strict';

// ── Plan enforcement (Free / Pro / Max) ──────────────────────────────────────
// Reads a user's plan + today's usage and answers "is this action allowed?".
// Only the FREE plan has hard limits; Pro/Max return {ok:true} on the base meters
// (they're unlimited there and differ only in premium-credit pool, which is
// measured, not gated, for now). Mirrors usageMeter.checkQuota's design:
//   • per-user 30s cache so the hot path doesn't pay a DB read every request
//     (a free user can overshoot by at most 30s of traffic — fine for a product
//     cap, not a billing ledger),
//   • FAILS CLOSED on a DB error (CLAUDE.md invariant 1): a usage count that
//     can't be read refuses with "try again" (not cached, so the next request
//     re-reads), and premium falls back to the base model. An unread plan is
//     Free, the tightest limits, also not cached. It used to fail open, which
//     handed out unmetered capacity whenever the database stumbled.

const { pool } = require('./db');
const { getPlan } = require('./config');
const { paidByUser } = require('./llmAuth');
const logger = require('./logger');

const _CACHE_TTL_MS = 30_000;
const _planCache  = new Map(); // userId → { at, plan }
const _usageCache = new Map(); // userId → { at, aiRequests, dictationSeconds, meetingCount }

/** The user's plan name ('free'|'pro'|'max'|'byo'|'enterprise'), cached 30s.
 *  Unknown/missing → 'free'. A member of a company (ADR 0037) is on
 *  'enterprise' while the company's license is active and on the tightest
 *  plan when it is not (companyGate refuses their requests then anyway): a
 *  company's people are never billed, and their own `users.plan` is left as it
 *  was, so leaving the company brings back whatever they had. */
async function getUserPlan(userId) {
  return _plan(userId, false);
}

/**
 * The same plan, but a read that fails THROWS instead of reading as Free. For a
 * caller that acts on Free: the task runner pauses a task over it, so a
 * database blip once paused a paying user's task. A gate that only limits what
 * a request may do keeps getUserPlan (fail closed: Free).
 */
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
    return 'free';   // not cached: a paying user is back on their plan at the next read
  }
  if (_planCache.size > 10_000) _planCache.clear();
  _planCache.set(userId, { at: now, plan });
  return plan;
}

/** Today's usage relevant to the free caps, cached 30s. One round trip.
 *  - aiRequests: COUNT of user ACTIONS (usage_transactions kind command|quickdot,
 *    and task: a scheduled task's run, ADR 0023),
 *    NOT raw LLM calls. One command fans out into title/summary/matcher sub-calls;
 *    those roll up under the one transaction, so a command counts as 1, not 3.
 *  - dictationSeconds: usage_events STT seconds for endpoint='transcribe' only —
 *    deliberately EXCLUDES meeting streaming, which is capped separately.
 *  - meetingCount: meetings started today. */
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
    // Fail CLOSED (CLAUDE.md invariant 1): an unread usage count is not zero.
    // Not cached, so the next request re-reads.
    logger.warn('plan', `usage read failed (refusing request): ${e.message}`);
    return { ...row, unavailable: true };
  }
  row.at = now;
  if (_usageCache.size > 10_000) _usageCache.clear();
  _usageCache.set(userId, row);
  return row;
}

/** Drop the cached plan for a user (call after an admin plan change). */
function bustPlan(userId) { _planCache.delete(userId); }
/** Forget every cached plan: a company's license changed, and with it the plan of all its people (ADR 0037). */
function bustAllPlans() { _planCache.clear(); }
/** Drop the cached usage for a user (call after a metered action if you want the
 *  next gate to see fresh counts sooner than 30s — optional). */
function bustUsage(userId) { _usageCache.delete(userId); _premCache.delete(userId); }

/**
 * Is a metered action allowed under the user's plan today?
 * @param {string} userId
 * @param {'ai'|'dictation'|'meeting'} kind
 * @returns {Promise<{ok:boolean, reason?:string, code?:string}>}
 */
async function checkPlanLimit(userId, kind) {
  if (!userId) return { ok: true };
  const planName = await getUserPlan(userId);
  const plan = getPlan(planName);
  // Analytics: which limits users actually hit is THE upgrade-driver signal.
  // Also stamps the person's plan tier ($set) so charts can filter by plan.
  const _deny = (ret) => {
    try { require('./analytics').track(userId, 'plan_limit_hit', { kind, code: ret.code, plan: planName || 'free', $set: { plan: planName || 'free' } }); } catch {}
    return ret;
  };

  // Two kinds of ceiling:
  //  • a VISIBLE daily cap (Free) — hitting it prompts an upgrade;
  //  • a HIDDEN fair-use ceiling (Pro/Max, set far above real use) — hitting it
  //    is an abuse/runaway guard, so the message says "resets at midnight", not
  //    "upgrade" (they're already paying).
  const visible =
    kind === 'ai'        ? plan.dailyAiCommands   :
    kind === 'dictation' ? plan.dailyDictationMin :
    kind === 'meeting'   ? plan.meetingsPerDay    : null;
  const fair =
    kind === 'ai'        ? plan.fairUseAiCommands   :
    kind === 'dictation' ? plan.fairUseDictationMin :
    kind === 'meeting'   ? plan.fairUseMeetings     : null;
  const limit = visible != null ? visible : fair;
  if (limit == null) return { ok: true };            // truly unlimited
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

// ── Monthly PREMIUM credit pool (Pro/Max) ────────────────────────────────────
// The pool funds PREMIUM usage only (premium models + cloud streaming STT).
// Base models are unlimited by design and must NOT draw it down — plans differ
// ONLY in this premium allowance (see config.js PLANS). When it's spent,
// premium-model picks clamp down to base models (graceful fallback, base keeps
// working) until the pool resets next month.
//
// Source of truth: usage_events.credits WHERE is_premium — the SAME filter the
// Subscription screen displays (routes/subscription.js), so the bar the user
// sees and the number that gates them can never disagree. (Previously this
// summed usage_transactions.total_credits — base + STT + embeddings — so base
// usage burned the "premium" pool and display never matched enforcement.)
// 30s-cached; fails CLOSED on DB error (premium off → base model; not cached).
const _premCache = new Map(); // userId → { at, used, topup, overflowBefore }
async function creditsUsedThisMonth(userId) {
  return (await _premiumUsage(userId)).used;
}

// ── Top-ups (credit_topups) ─────────────────────────────────────────────────
// Bought credits never expire and are spent only AFTER the month's pool. The
// balance is DERIVED, not kept: purchases minus the premium overflow beyond
// the pool in every PREVIOUS billing period. Before a user's first top-up the
// gate clamped premium at the pool, so earlier periods contribute ~0 overflow
// (≤ 30s of cache overshoot) and no backfill is needed.

// The UTC calendar-month start — the fallback period boundary for a user with
// no billing_periods row yet: never subscribed, a PLAN_OVERRIDES test account,
// or an existing subscriber who hasn't hit a renewal webhook since billing
// periods shipped. Real subscribers migrate off this the moment their next
// customer.subscription.updated arrives; it is temporary for them, permanent
// for accounts with no Stripe subscription at all.
/**
 * When the current credit period ends — the day the premium pool refills. The
 * same row (and the same stale-row rule) as currentPeriodStart; without a live
 * billing period, the next calendar month's first day (UTC).
 */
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

/**
 * The start of USERID's current billing period: their Stripe subscription's
 * most recent period_start (from billing_periods — written by
 * stripeWebhook.js on every renewal), or the calendar month if there is no
 * row yet. Shared with usageMeter.checkQuota's monthly cost ceiling, so both
 * resets land on the same boundary.
 */
async function currentPeriodStart(userId) {
  if (!userId) return _calendarMonthStart();
  try {
    const { rows } = await pool.query(
      `SELECT period_start, period_end FROM billing_periods
       WHERE user_id = $1 ORDER BY period_start DESC LIMIT 1`,
      [userId]
    );
    const r = rows[0];
    // period_end in the future = this IS the current period. A row whose
    // period_end has already passed (a renewal webhook hasn't arrived yet —
    // Stripe usually fires within minutes, but a lag exists) is stale; fall
    // to the calendar-month boundary rather than pin the user to a period
    // that has technically ended, which self-heals the moment the renewal
    // webhook lands and never wrongly WITHHOLDS a reset.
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

  // The sliver older than the earliest real period (or all of history, if
  // there are no real periods): calendar-month buckets against the current
  // plan's pool, same as before this feature existed.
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
    // Fail CLOSED: unread premium usage is not "nothing used". Not cached;
    // allowPremium then says no, so a premium pick falls back to the base
    // model (which keeps working) instead of running unmetered.
    logger.warn('plan', `premium usage read failed (premium off for this request): ${e.message}`);
    return { used: 0, topup: 0, overflowBefore: 0, unavailable: true };
  }
  if (_premCache.size > 10_000) _premCache.clear();
  _premCache.set(userId, row);
  return row;
}

/**
 * The user's premium credit position this month, in one object — the same
 * numbers the gate enforces with and the Subscription screen shows.
 *   pool          the plan's included monthly credits
 *   used          premium credits spent this month (pool first, then top-ups)
 *   topupBalance  bought credits still unspent (after this month's overflow)
 *   available     pool + top-ups carried in — what `used` is allowed to reach
 */
async function premiumAllowance(userId, planNameOrObj) {
  const plan = typeof planNameOrObj === 'string' ? getPlan(planNameOrObj) : (planNameOrObj || getPlan('free'));
  const pool_ = plan.monthlyPremiumCredits || 0;
  const u = await _premiumUsage(userId);
  const topupIn = Math.max(0, u.topup - u.overflowBefore);          // carried into this month
  const topupBalance = Math.max(0, topupIn - Math.max(0, u.used - pool_));
  const out = { pool: pool_, used: u.used, topupBalance, topupIn, available: pool_ + topupIn };
  if (u.unavailable) out.unavailable = true;
  return out;
}

/** May this user run a PREMIUM model right now? False for plans without premium,
 *  or when the monthly pool AND any bought credits are spent (→ caller falls
 *  back to base).
 *
 *  Always true when the request runs on the user's own AI key (ADR 0022): the
 *  pool and Free's base-only rule exist because premium models cost QuickMind
 *  more, and on their key they cost QuickMind nothing. Picking a model in
 *  Settings stays a paid-plan feature (modelSelection, enforced in the route),
 *  so Free still runs on Auto, which may now choose a premium model. */
async function allowPremium(userId, planNameOrObj) {
  if (paidByUser()) return true;
  const plan = typeof planNameOrObj === 'string' ? getPlan(planNameOrObj) : (planNameOrObj || getPlan('free'));
  if (!plan.premiumModels) return false;
  if ((plan.monthlyPremiumCredits || 0) <= 0) return true;   // premium with no metered pool
  const a = await premiumAllowance(userId, plan);
  if (a.unavailable) return false;   // couldn't read the pool: base model, not unmetered premium
  return a.used < a.available;
}

/**
 * Is creating another static resource allowed? The caller passes the user's
 * CURRENT count (it already has/queries it). Only Free is capped.
 * @param {string} planName
 * @param {'dictionary'|'rule'|'quickdot'} resource
 * @param {number} currentCount
 */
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
