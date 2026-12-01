'use strict';

// ── GET /api/subscription ─────────────────────────────────────────────────────
// Everything the desktop's Subscription screen needs, from REAL data: the user's
// plan, price, and this-period usage for each metered surface + each static
// resource cap. `limit: null` means unlimited (Pro/Max). The window is the plan's
// period — Free reads "today", Pro/Max read "this calendar month".

const express = require('express');
const authenticate = require('../middleware/authenticate');
const { pool } = require('../db');
const { upsertUser } = require('../conversationSync');
const { loadUserSettings } = require('../db/settings');
const { getUserPlan, premiumAllowance } = require('../planGate');
const { getPlan, PLANS, PLAN_KEYS, TOPUP_PACKS } = require('../config');
const { graceEndsAt } = require('../billingState');

// The plan table as the clients may see it: every limit that decides what a
// card promises, nothing that decides how the server enforces it (the hidden
// fair-use ceilings are included only so Max can say it has higher ones).
const PUBLIC_PLAN_FIELDS = [
  'name', 'price', 'period',
  'dailyAiCommands', 'dailyDictationMin', 'meetingsPerDay', 'meetingMaxMinutes', 'connectedApps',
  'modelSelection', 'premiumModels', 'chatImport', 'memory', 'rules', 'aiApps', 'monthlyPremiumCredits',
  'ownKey', 'ownKeyRequired', 'assistant',
  'fairUseAiCommands', 'fairUseDictationMin',
  'scheduledTasks',
];
function publicPlans() {
  const out = {};
  for (const key of PLAN_KEYS) {
    const p = PLANS[key];
    if (!p) continue;
    out[key] = {};
    for (const f of PUBLIC_PLAN_FIELDS) out[key][f] = p[f] === undefined ? null : p[f];
  }
  return out;
}
const { isConfigured: billingConfigured, purchasablePacks, priceForPlan } = require('../stripeClient');
const logger = require('../logger');

const router = express.Router();
router.use(authenticate);

router.get('/', async (req, res) => {
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const planName = await getUserPlan(userId);
    const plan = getPlan(planName);

    // Window start: 'day' → today (UTC), 'month' → first of this month (UTC).
    // A single date param serves both the DATE `usage.date` and the TIMESTAMPTZ
    // `created_at`/`started_at` comparisons below.
    const now = new Date();
    const windowStart = plan.period === 'month'
      ? `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`
      : now.toISOString().slice(0, 10);

    const [usageRow, creditRows, settings] = await Promise.all([
      pool.query(
        `SELECT
           COALESCE((SELECT COUNT(*) FROM usage_transactions
                     WHERE user_id = $1 AND kind IN ('command','quickdot','task')
                       AND created_at >= $2::date), 0)                                   AS ai_commands,
           COALESCE((SELECT SUM(stt_seconds) FROM usage_events
                     WHERE user_id = $1 AND kind = 'stt' AND endpoint = 'transcribe'
                       AND created_at >= $2::date), 0)                                   AS dictation_seconds,
           COALESCE((SELECT COUNT(*) FROM meetings
                     WHERE user_id = $1 AND started_at >= $2::date), 0)                  AS meetings,
           COALESCE((SELECT COUNT(*) FROM user_integrations
                     WHERE user_id = $1 AND access_token IS NOT NULL), 0)               AS connected_apps,
           COALESCE((SELECT COUNT(*) FROM dictionary WHERE user_id = $1), 0)            AS dictionaries,
           COALESCE((SELECT COUNT(*) FROM quickdot_prompts
                     WHERE user_id = $1 AND is_builtin = false), 0)                     AS quickdot_prompts`,
        [userId, windowStart]
      ),
      // Per-category credit consumption for the ONE unified credit bar (paid plans).
      // Endpoint → category so every sub-call lands in the right colour segment.
      // PREMIUM ONLY (is_premium) — the pool is the premium allowance, and this is
      // the exact filter planGate.creditsUsedThisMonth enforces with, so the bar
      // the user sees always matches the number that gates premium access. Base
      // models are unlimited and deliberately excluded.
      pool.query(
        `SELECT
           CASE
             WHEN endpoint LIKE 'meeting%'                                    THEN 'meetings'
             WHEN endpoint IN ('transcribe','dictation-cleanup','dictation') THEN 'dictation'
             WHEN endpoint IN ('embedding','conv-summary','conv-extract','narrative','preferences')
                  OR endpoint LIKE 'memory%'                                  THEN 'memory'
             ELSE 'command'
           END AS category,
           COALESCE(SUM(credits), 0) AS credits
         FROM usage_events
         WHERE user_id = $1 AND is_premium = true AND created_at >= $2::date
         GROUP BY category`,
        [userId, windowStart]
      ),
      loadUserSettings(userId).catch(() => ({})),
    ]);

    // AI on the user's own key this period (ADR 0022): which key is switched on
    // and what it has spent, estimated at list prices. None of it is in the
    // credit breakdown above, which is QuickMind's allowance only. Its own
    // query, so a failure here never costs the user the rest of the screen.
    let ownKey = null;
    try {
      const { rows } = await pool.query(
        `SELECT
           (SELECT provider FROM user_llm_keys WHERE user_id = $1 AND active LIMIT 1)        AS provider,
           COALESCE((SELECT SUM(user_cost_usd) FROM usage_events
                     WHERE user_id = $1 AND paid_by = 'user' AND created_at >= $2::date), 0) AS cost_usd,
           COALESCE((SELECT COUNT(*) FROM usage_events
                     WHERE user_id = $1 AND paid_by = 'user' AND created_at >= $2::date), 0) AS calls`,
        [userId, windowStart]
      );
      const o = rows[0] || {};
      if (o.provider || Number(o.calls) > 0) {
        ownKey = {
          provider: o.provider || null,   // the key switched on now, if any
          estCostUsd: Math.round(Number(o.cost_usd || 0) * 10000) / 10000,
          calls: Number(o.calls || 0),
        };
      }
    } catch (e) { logger.warn('subscription', `own-key usage read failed: ${e.message}`); }

    // Billing state (Stripe) — drives whether the UI shows Upgrade vs Manage.
    // cancelAt: the paid plan was cancelled and ends then. purchasable: the
    // paid plans with a Stripe price, the ones a card can offer to buy.
    // paymentFailed: a renewal was declined and Stripe is retrying; the plan
    // stays until graceEndsAt (billingState.js), then Free unless it is paid.
    let billing = {
      configured: billingConfigured(), status: null, hasSubscription: false, currentPeriodEnd: null, cancelAt: null,
      paymentFailed: false, graceEndsAt: null,
      purchasable: billingConfigured() ? ['byo', 'pro', 'max'].filter((p) => priceForPlan(p)) : [],
    };
    try {
      const { rows } = await pool.query(
        'SELECT subscription_status, stripe_subscription_id, current_period_end, subscription_cancel_at, payment_failed_at FROM users WHERE id = $1', [userId]);
      if (rows[0]) {
        billing.status = rows[0].subscription_status || null;
        billing.hasSubscription = !!rows[0].stripe_subscription_id;
        billing.currentPeriodEnd = rows[0].current_period_end || null;
        billing.cancelAt = rows[0].subscription_cancel_at || null;
        billing.paymentFailed = billing.hasSubscription && (billing.status === 'past_due' || billing.status === 'unpaid');
        billing.graceEndsAt = billing.status === 'past_due' ? graceEndsAt(rows[0].payment_failed_at) : null;
      }
    } catch (e) { /* billing columns may not exist pre-migration — non-fatal */ }

    const u = usageRow.rows[0] || {};
    const rulesCount = Array.isArray(settings.writingRules) ? settings.writingRules.length : 0;
    const meter = (used, limit) => ({ used, limit: limit == null ? null : limit });

    // Build the unified credit breakdown (paid plans only — Free has no pool).
    const _cat = { command: 0, dictation: 0, memory: 0, meetings: 0 };
    for (const r of creditRows.rows) {
      const k = r.category in _cat ? r.category : 'command';
      _cat[k] += Number(r.credits || 0);
    }
    const _round = n => Math.round(n * 100) / 100;
    // Top-ups: the SAME allowance object the gate enforces with, so the balance
    // the user sees is the one that decides when premium models stop.
    let allowance = null;
    if (plan.premiumModels) {
      try { allowance = await premiumAllowance(userId, plan); } catch (e) { logger.warn('subscription', `allowance read failed: ${e.message}`); }
    }
    const creditBreakdown = plan.premiumModels ? {
      pool: plan.monthlyPremiumCredits,
      used: _round(_cat.command + _cat.dictation + _cat.memory + _cat.meetings),
      // Bought credits still unspent, and the total this month may reach
      // (pool + carried-in top-ups). Both 0/pool when nothing was bought.
      topupBalance: _round(allowance ? allowance.topupBalance : 0),
      available:    _round(allowance ? allowance.available : (plan.monthlyPremiumCredits || 0)),
      categories: [
        { key: 'command',   label: 'Commands',  used: _round(_cat.command) },
        { key: 'dictation', label: 'Dictation', used: _round(_cat.dictation) },
        { key: 'memory',    label: 'Memory',    used: _round(_cat.memory) },
        { key: 'meetings',  label: 'Meetings',  used: _round(_cat.meetings) },
      ],
    } : null;
    // Credit packs the client may offer: only those with a Stripe Price
    // configured, and only to a plan that can spend them.
    const _buyable = new Set(billingConfigured() ? purchasablePacks() : []);
    const topups = {
      available: plan.premiumModels && _buyable.size > 0,
      balance: creditBreakdown ? creditBreakdown.topupBalance : 0,
      packs: Object.values(TOPUP_PACKS).filter(p => _buyable.has(p.key)).map(p => ({ key: p.key, usd: p.usd, credits: p.credits })),
    };

    res.json({
      subscription: {
        plan: planName,
        planName: plan.name,
        price: plan.price,
        period: plan.period,
        modelSelection: plan.modelSelection,   // false → renderer locks the picker to Auto
        premiumModels: plan.premiumModels,
        chatImport: plan.chatImport,           // false → renderer locks the Import screen (Pro/Max only)
        memory: plan.memory,                   // false → renderer locks the Memory screen (Pro/Max only)
        rules: plan.rules,                     // false → renderer locks the Styles & Rules screen (Pro/Max only)
        aiApps: !!plan.aiApps,                 // false → renderer locks "Use QuickMind in other AI apps" (Pro/Max only)
        // false → Settings shows Enable QuickMind Assistant as a Pro feature (ADR 0025).
        // Always false while it is switched off (alpha, assistantEnabled).
        assistant: require('../assistantCapabilities').assistantEnabled() && !!plan.assistant,
        meetingMaxMinutes: plan.meetingMaxMinutes, // per-meeting cap (Free 10; null = uncapped) → desktop auto-stop
        billing,                                   // { configured, status, hasSubscription, currentPeriodEnd, cancelAt, paymentFailed, graceEndsAt, purchasable }
        // Metered surfaces (reset each period).
        meters: {
          aiCommands:    meter(Number(u.ai_commands || 0), plan.dailyAiCommands),
          dictationMin:  meter(Math.round(Number(u.dictation_seconds || 0) / 6) / 10, plan.dailyDictationMin), // 1-dp minutes
          meetings:      meter(Number(u.meetings || 0), plan.meetingsPerDay),
          connectedApps: meter(Number(u.connected_apps || 0), plan.connectedApps),
        },
        // Unified credit pool + per-category breakdown (paid plans). Null on Free.
        creditBreakdown,
        // Credit packs: { available, balance, packs:[{key,usd,credits}] }.
        topups,
        // AI on the user's own key this period: { provider, estCostUsd, calls },
        // or null when they have none switched on and none used.
        ownKey,
        // The plan TABLE, so the cards say what the limits are rather than a
        // hand-written approximation (desktop/src/shared/plan-copy.js).
        plans: publicPlans(),
        // Static resource caps (not period-based — current totals).
        resources: {
          dictionaries:    meter(Number(u.dictionaries || 0), plan.maxDictionaries),
          rules:           meter(rulesCount, plan.maxRules),
          quickdotPrompts: meter(Number(u.quickdot_prompts || 0), plan.maxQuickdotPrompts),
        },
      },
    });
  } catch (err) {
    logger.error('subscription', `GET failed: ${err.message}`);
    res.status(500).json({ error: 'Failed to load subscription' });
  }
});

module.exports = router;
