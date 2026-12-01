// ── Usage & cost metering ─────────────────────────────────────────────────────
// Records per-user, per-day consumption (LLM tokens, STT seconds, embedding
// tokens) and an estimated USD cost into the `usage` table, so unit economics
// ("what does an active user cost me?") are visible before any billing exists.
//
// Token counts on the hot path are ESTIMATED from text length (~4 chars/token),
// not exact tokenizer output — costs are an order-of-magnitude guide (±~25%),
// which is the right precision for the pricing/viability decision this feeds.
// Swapping in exact provider usage later is a localized change (feed real token
// counts into recordUsage instead of estimateTokens()).

const { AsyncLocalStorage } = require('async_hooks');
const { randomUUID } = require('crypto');
const { pool } = require('./db');
const { PRICING, QUOTA, CREDITS, costToCredits, isPremiumModel, dailyCostCapUsd, monthlyCostCapUsd } = require('./config');
// Whose key paid (ADR 0022): a call on the user's own key, or their company's
// (ADR 0037 addendum), costs QuickMind nothing, so it is recorded at zero cost
// and zero credits, its spend kept apart.
const { paidByUser, payerOf } = require('./llmAuth');
const logger = require('./logger');

// usage_events.paid_by (migrations.js keeps the column's CHECK to these).
const PAYERS = new Set(['quickmind', 'user', 'company']);

// ── Per-transaction cost aggregation ────────────────────────────────────────
// A single user action ("handshake") fans out into many billed calls — the main
// answer PLUS title, memory extract/reconcile/save, conv-summary, embeddings.
// An AsyncLocalStorage context lets every meter call (even fire-and-forget
// background work spawned within the request) add its cost to one running tally,
// so we can log a single [TOTAL] line covering the whole transaction end-to-end.
const _txn = new AsyncLocalStorage();

/** Begin a cost transaction for the current async context (call once per request).
 *  Pass { userId, kind } so the transaction can be persisted per user. */
function startTxn(meta = {}) {
  const store = { id: randomUUID(), meta, entries: [], pending: [], startedAt: Date.now() };
  _txn.enterWith(store);
  return store;
}
/** Run `fn` as one transaction outside any request (a scheduled task run, ADR
 *  0023), then persist its rollup. Bound with run(), so nothing that runs after
 *  it inherits the store, unlike startTxn's enterWith. */
async function runInTxn(meta, fn) {
  const store = { id: randomUUID(), meta, entries: [], pending: [], startedAt: Date.now() };
  try {
    return await _txn.run(store, fn);
  } finally {
    await flushTxn(store).catch(() => {});
  }
}
/** The active transaction's id (so events can be tagged), or null. */
function _txnId() {
  const s = _txn.getStore();
  return s ? s.id : null;
}
/** The active transaction's user, or null — lets deep call sites that don't
 *  thread a userId (e.g. getEmbedding) still attribute their usage_events row
 *  to the user whose action triggered them. */
function _txnUserId() {
  const s = _txn.getStore();
  return (s && s.meta && s.meta.userId) || null;
}
/** Record a cost entry into the active transaction, if any. */
function _txnAdd(endpoint, costUsd, extra) {
  const s = _txn.getStore();
  if (s) s.entries.push({ endpoint: endpoint || 'llm', costUsd: costUsd || 0, ...extra });
}
/** Track a background promise so flushTxn waits for it before totaling. */
function trackTxn(promise) {
  const s = _txn.getStore();
  if (s && promise && typeof promise.then === 'function') s.pending.push(Promise.resolve(promise).catch(() => {}));
  return promise;
}
/** Wait for tracked background work, then log a single end-to-end [TOTAL] line. */
async function flushTxn(store) {
  const s = store || _txn.getStore();
  if (!s || s._flushed) return;
  s._flushed = true;
  if (s.pending.length) { try { await Promise.allSettled(s.pending); } catch {} }
  const total = s.entries.reduce((a, e) => a + (e.costUsd || 0), 0);
  const byEp = {};
  for (const e of s.entries) byEp[e.endpoint] = (byEp[e.endpoint] || 0) + (e.costUsd || 0);
  const breakdown = Object.entries(byEp)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=$${v.toFixed(5)}`)
    .join(' ');
  const label = s.meta.label || 'transaction';
  const durationMs = Date.now() - s.startedAt;
  logger.info('cost',
    `[TOTAL] ${label} calls=${s.entries.length} ${durationMs}ms ` +
    `$=${total.toFixed(5)} (${breakdown})`);

  // Persist a per-transaction rollup so any user's actions can be inspected
  // individually (each action's credit burn + which models its sub-calls used).
  // Fire-and-forget — never blocks or throws on the response path.
  if (s.meta.userId && !s._persisted && s.entries.length) {
    s._persisted = true;
    const totalCredits   = s.entries.reduce((a, e) => a + (e.credits || 0), 0);
    const premiumCredits = s.entries.reduce((a, e) => a + (e.isPremium ? (e.credits || 0) : 0), 0);
    // What the user's own key spent within this action (ADR 0022): kept apart
    // from total_cost_usd, which stays QuickMind's spend only.
    const userCost       = s.entries.reduce((a, e) => a + (e.userCostUsd || 0), 0);
    const models = [...new Set(s.entries.map(e => e.model).filter(Boolean))];
    // Primary = the main answer's model (command/chat/quickdot), else the priciest call.
    const mainEntry = s.entries.find(e => /^(command|chat|quickdot)/.test(e.endpoint || ''))
      || s.entries.slice().sort((a, b) => ((b.costUsd || 0) + (b.userCostUsd || 0)) - ((a.costUsd || 0) + (a.userCostUsd || 0)))[0];
    pool.query(
      `INSERT INTO usage_transactions
         (id, user_id, kind, endpoint, primary_model, models, calls, total_cost_usd, total_credits, premium_credits, duration_ms, user_cost_usd)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [s.id, s.meta.userId, s.meta.kind || label, s.meta.endpoint || (mainEntry && mainEntry.endpoint) || null,
       mainEntry && mainEntry.model || null, models.join(','), s.entries.length,
       total, Math.round(totalCredits * 100) / 100, Math.round(premiumCredits * 100) / 100, durationMs, userCost]
    ).catch(e => logger.warn('usage', `usage_transactions insert failed: ${e.message}`));
  }
  return total;
}

/** Estimate token count from text length. */
function estimateTokens(text) {
  if (!text) return 0;
  const s = typeof text === 'string' ? text : String(text);
  return Math.ceil(s.length / (PRICING.charsPerToken || 4));
}

/** USD cost of an LLM call given model id + input/output token counts. */
const _unpricedWarned = new Set();
function llmCostUsd(model, inputTokens, outputTokens) {
  const rate = PRICING.tokensPerMillionUsd[model];
  if (!rate && model && !_unpricedWarned.has(model)) {
    // Silent default-rate pricing has bitten before (flash-lite billed at Sonnet
    // rates, 30× over). Warn once per model so a missing table entry is VISIBLE.
    _unpricedWarned.add(model);
    logger.warn('cost', `model "${model}" missing from PRICING.tokensPerMillionUsd — billing at default ($${PRICING.defaultTokensPerMillionUsd.input}/$${PRICING.defaultTokensPerMillionUsd.output} per 1M)`);
  }
  const r = rate || PRICING.defaultTokensPerMillionUsd;
  return ((inputTokens || 0) * r.input + (outputTokens || 0) * r.output) / 1_000_000;
}

/**
 * USD cost of `seconds` of speech-to-text.
 * kind: 'batch' (pre-recorded dictation/commands) | 'streaming' (meetings,
 * live dictation) — Deepgram bills the two differently.
 */
function sttCostUsd(seconds, kind = 'batch') {
  const rate = kind === 'streaming' ? PRICING.sttStreamPerMinuteUsd : PRICING.sttBatchPerMinuteUsd;
  return ((seconds || 0) / 60) * rate;
}

/** USD cost of embedding `tokens` tokens. */
function embeddingCostUsd(tokens) {
  return ((tokens || 0) * PRICING.embeddingPerMillionUsd) / 1_000_000;
}

/** USD cost of `chars` characters of Aura text-to-speech (read-aloud). */
function ttsCostUsd(chars) {
  return ((chars || 0) / 1000) * (PRICING.ttsPerThousandCharsUsd || 0);
}

/**
 * Accumulate a usage delta for a user on the current date (upsert).
 * Fire-and-forget — never throws, never blocks the response path.
 *
 * @param {string} userId
 * @param {object} d
 * @param {number} [d.requests=0]        AI requests to add
 * @param {number} [d.inputTokens=0]
 * @param {number} [d.outputTokens=0]
 * @param {number} [d.embeddingTokens=0]
 * @param {number} [d.sttSeconds=0]
 * @param {number} [d.costUsd=0]         pre-computed cost to add (USD), QuickMind's spend
 * @param {number} [d.userCostUsd=0]     what the user's own AI key spent (ADR 0022)
 */
async function recordUsage(userId, d = {}) {
  if (!userId) return;
  const requests        = d.requests        || 0;
  const inputTokens     = d.inputTokens     || 0;
  const outputTokens    = d.outputTokens    || 0;
  const embeddingTokens = d.embeddingTokens || 0;
  const sttSeconds      = d.sttSeconds      || 0;
  const costUsd         = d.costUsd         || 0;
  const userCostUsd     = d.userCostUsd     || 0;
  try {
    await pool.query(
      `INSERT INTO usage (user_id, date, ai_requests, input_tokens, output_tokens, embedding_tokens, stt_seconds, est_cost_usd, user_cost_usd)
       VALUES ($1, CURRENT_DATE, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (user_id, date) DO UPDATE SET
         ai_requests      = usage.ai_requests      + EXCLUDED.ai_requests,
         input_tokens     = usage.input_tokens     + EXCLUDED.input_tokens,
         output_tokens    = usage.output_tokens    + EXCLUDED.output_tokens,
         embedding_tokens = usage.embedding_tokens + EXCLUDED.embedding_tokens,
         stt_seconds      = usage.stt_seconds      + EXCLUDED.stt_seconds,
         est_cost_usd     = usage.est_cost_usd     + EXCLUDED.est_cost_usd,
         user_cost_usd    = usage.user_cost_usd    + EXCLUDED.user_cost_usd`,
      [userId, requests, inputTokens, outputTokens, embeddingTokens, sttSeconds, costUsd, userCostUsd]
    );
  } catch (e) {
    logger.warn('usage', `recordUsage failed: ${e.message}`);
  }
}

/**
 * Append one per-request cost event to `usage_events` for cost-by-feature /
 * cost-by-model breakdowns. Fire-and-forget — never throws, never blocks.
 *
 * @param {string} userId
 * @param {object} e
 * @param {string} e.kind            'llm' | 'stt'
 * @param {string} [e.endpoint]      feature label ('command','chat','dictation-cleanup','transcribe',…)
 * @param {string} [e.model]         model id (llm only)
 * @param {number} [e.inputTokens=0]
 * @param {number} [e.outputTokens=0]
 * @param {number} [e.sttSeconds=0]
 * @param {number} [e.images=0]
 * @param {number} [e.costUsd=0]     QuickMind's spend
 * @param {string} [e.paidBy]        'quickmind' (default) | 'user' — the user's own AI key (ADR 0022)
 *                                   | 'company' — their company's key (ADR 0037 addendum)
 * @param {number} [e.userCostUsd=0] what that key (theirs or their company's) spent
 */
async function recordEvent(userId, e = {}) {
  try {
    await pool.query(
      `INSERT INTO usage_events (user_id, kind, endpoint, model, input_tokens, output_tokens, stt_seconds, images, est_cost_usd, transaction_id, credits, is_premium, paid_by, user_cost_usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [userId || null, e.kind || 'llm', e.endpoint || null, e.model || null,
       e.inputTokens || 0, e.outputTokens || 0, e.sttSeconds || 0, e.images || 0, e.costUsd || 0,
       e.transactionId || _txnId(), e.credits != null ? e.credits : costToCredits(e.costUsd), !!e.isPremium,
       PAYERS.has(e.paidBy) ? e.paidBy : 'quickmind', e.userCostUsd || 0]
    );
  } catch (err) {
    logger.warn('usage', `recordEvent failed: ${err.message}`);
  }
}

/**
 * Convenience: meter one LLM request. Prefers REAL provider accounting when the
 * caller passes it (m.usage — OpenRouter's usage object); otherwise falls back to
 * exact token counts, then to length-estimated text. Computes cost, records it,
 * and logs a line.
 *
 * @param {string} userId
 * @param {object} m
 * @param {string} m.model            model id used (for pricing)
 * @param {string} [m.endpoint]       label for the log line (e.g. 'command')
 * @param {object} [m.usage]          provider usage: { prompt_tokens, completion_tokens,
 *                                    cost, prompt_tokens_details:{cached_tokens} }
 * @param {number} [m.inputTokens]    exact input tokens (preferred if known)
 * @param {number} [m.outputTokens]   exact output tokens (preferred if known)
 * @param {string} [m.inputText]      input text to estimate tokens from
 * @param {string} [m.outputText]     output text to estimate tokens from
 * @param {number} [m.images=0]       number of vision images included
 * @param {boolean} [m.countRequest=true] whether to increment ai_requests
 * @param {string} [m.paidBy]         'quickmind' | 'user' | 'company'; defaults to
 *                                    whoever's key the request's context runs on (llmAuth)
 */
function meterLLM(userId, m = {}) {
  const u = m.usage || null;
  const realIn  = u && Number.isFinite(Number(u.prompt_tokens))     ? Number(u.prompt_tokens)     : null;
  const realOut = u && Number.isFinite(Number(u.completion_tokens)) ? Number(u.completion_tokens) : null;
  const cachedTokens = Number(u?.prompt_tokens_details?.cached_tokens) || 0;

  const inputTokens = realIn != null
    ? realIn   // real counts already include vision-image tokens
    : (m.inputTokens != null ? m.inputTokens : estimateTokens(m.inputText)) +
      (m.images || 0) * PRICING.visionTokensPerImage;
  const outputTokens = realOut != null
    ? realOut
    : (m.outputTokens != null ? m.outputTokens : estimateTokens(m.outputText));

  // Cost, best source first:
  //  1. Provider-reported cost (OpenRouter usage.cost) — the actual billed USD,
  //     cache discounts and web-plugin fees included. Nothing to get wrong.
  //  2. Real token counts × our rate table, with cached prompt tokens discounted
  //     (cache reads bill at ~10% of the input rate — previously they were billed
  //     at FULL rate, systematically overcounting our busiest cached paths).
  //  3. Char-count estimates × rate table (legacy fallback).
  let costUsd;
  let costSource;
  if (u && Number.isFinite(Number(u.cost)) && Number(u.cost) >= 0) {
    costUsd = Number(u.cost);
    costSource = 'provider';
  } else if (realIn != null) {
    const cachedMult = PRICING.cachedInputMultiplier ?? 0.1;
    const freshIn = Math.max(0, inputTokens - cachedTokens);
    costUsd = llmCostUsd(m.model, freshIn, outputTokens)
            + llmCostUsd(m.model, cachedTokens, 0) * cachedMult;
    costSource = 'tokens';
  } else {
    costUsd = llmCostUsd(m.model, inputTokens, outputTokens);
    costSource = 'estimate';
  }

  // ── On the user's own AI key (ADR 0022) ──────────────────────────────────
  // QuickMind spent nothing and no credit is drawn, so the row says exactly
  // that: est_cost_usd 0, credits 0, not premium. Every cost cap, the premium
  // pool, the Subscription screen and the admin figures read those, so none of
  // them can count this call. The request still counts (ai_requests, and the
  // action in usage_transactions): the daily command caps are product limits,
  // not cost limits. What the user's key spent is kept in user_cost_usd.
  // A company's key (ADR 0037 addendum) is recorded the same way, paid_by
  // 'company', so no cap or report needs to tell the two apart.
  const payer = PAYERS.has(m.paidBy) ? m.paidBy : payerOf();
  if (payer !== 'quickmind') {
    logger.info('cost',
      `[${m.endpoint || 'llm'}] model=${m.model} in=${inputTokens} out=${outputTokens} ` +
      `img=${m.images || 0}${cachedTokens ? ` cached=${cachedTokens}` : ''} ${payer} key $=${costUsd.toFixed(5)} (${costSource})`);
    recordUsage(userId, {
      requests: m.countRequest === false ? 0 : 1,
      inputTokens, outputTokens, userCostUsd: costUsd,
    });
    recordEvent(userId, {
      kind: 'llm', endpoint: m.endpoint, model: m.model,
      inputTokens, outputTokens, images: m.images || 0,
      costUsd: 0, credits: 0, isPremium: false, paidBy: payer, userCostUsd: costUsd,
    });
    _txnAdd(m.endpoint || 'llm', 0, { model: m.model, credits: 0, isPremium: false, userCostUsd: costUsd });
    _activity({ model: m.model, inputTokens, outputTokens, userCostUsd: costUsd, paidBy: payer });
    return { inputTokens, outputTokens, costUsd: 0, userCostUsd: costUsd };
  }

  const credits = costToCredits(costUsd);
  const premium = isPremiumModel(m.model);
  logger.info('cost',
    `[${m.endpoint || 'llm'}] model=${m.model} in=${inputTokens} out=${outputTokens} ` +
    `img=${m.images || 0}${cachedTokens ? ` cached=${cachedTokens}` : ''} $=${costUsd.toFixed(5)} (${costSource}) cr=${credits}${premium ? ' premium' : ''}`);
  // fire-and-forget — daily rollup + per-request event for feature/model breakdown
  recordUsage(userId, {
    requests: m.countRequest === false ? 0 : 1,
    inputTokens, outputTokens, costUsd,
  });
  recordEvent(userId, {
    kind: 'llm', endpoint: m.endpoint, model: m.model,
    inputTokens, outputTokens, images: m.images || 0, costUsd, credits, isPremium: premium,
  });
  _txnAdd(m.endpoint || 'llm', costUsd, { model: m.model, credits, isPremium: premium });
  _activity({ model: m.model, inputTokens, outputTokens, userCostUsd: 0, paidBy: 'quickmind' });
  return { inputTokens, outputTokens, costUsd };
}

// A company member's request is being recorded for its admins (companyActivity,
// ADR 0037 addendum 2026-11-06, phase 3): its tokens, model and the company's
// spend. Never allowed to break metering.
function _activity(call) {
  try { require('./companyActivity').addUsage(call); } catch { /* a detail for the admins, never the meter's problem */ }
}

/** Convenience: meter one embedding (Voyage) call by token count.
 *  Callers deep in the stack (getEmbedding) don't thread a userId — fall back to
 *  the active transaction's user so the usage_events row is attributed instead
 *  of orphaned (user_id NULL was invisible to the per-user display while the
 *  txn rollup still charged the user — display and enforcement disagreed). */
// local: made on the server's own machine (TEI, ADR 0046), so nobody billed
// QuickMind for it: the tokens are recorded, the cost is zero.
function meterEmbedding(userId, { endpoint = 'embedding', tokens = 0, local = false } = {}) {
  const uid = userId || _txnUserId();
  const costUsd = local ? 0 : embeddingCostUsd(tokens);
  const credits = costToCredits(costUsd);
  logger.info('cost', `[${endpoint}] embed_tokens=${tokens} $=${costUsd.toFixed(5)} cr=${credits}`);
  recordUsage(uid, { embeddingTokens: tokens, costUsd });
  recordEvent(uid, { kind: 'embedding', endpoint, inputTokens: tokens, costUsd, credits, isPremium: false });
  _txnAdd(endpoint, costUsd, { credits, isPremium: false });
  return { costUsd };
}

/** Convenience: meter one STT (Deepgram) call by audio duration. Streaming STT
 *  (meetings / live dictation) is treated as PREMIUM — that's the cloud-
 *  transcription a real allowance would draw down; batch dictation is base. */
function meterSTT(userId, seconds, { endpoint = 'transcribe', kind = 'batch' } = {}) {
  const costUsd = sttCostUsd(seconds, kind);
  const credits = costToCredits(costUsd);
  const premium = kind === 'streaming';
  logger.info('cost', `[${endpoint}] stt_seconds=${(seconds || 0).toFixed(1)} kind=${kind} $=${costUsd.toFixed(5)} cr=${credits}${premium ? ' premium' : ''}`);
  recordUsage(userId, { sttSeconds: seconds || 0, costUsd });
  recordEvent(userId, { kind: 'stt', endpoint, sttSeconds: seconds || 0, costUsd, credits, isPremium: premium });
  _txnAdd(endpoint, costUsd, { credits, isPremium: premium });
  return { costUsd };
}

/** Convenience: meter one Aura TTS (read-aloud) call by character count. */
function meterTTS(userId, chars, { endpoint = 'tts' } = {}) {
  const costUsd = ttsCostUsd(chars);
  const credits = costToCredits(costUsd);
  logger.info('cost', `[${endpoint}] tts_chars=${chars || 0} $=${costUsd.toFixed(5)} cr=${credits}`);
  recordUsage(userId, { costUsd });
  recordEvent(userId, { kind: 'tts', endpoint, images: 0, costUsd, credits, isPremium: false });
  _txnAdd(endpoint, costUsd, { credits, isPremium: false });   // roll into the active txn like every other meter
  return { costUsd };
}

// ── Per-user quota enforcement (daily + monthly) ─────────────────────────────
// Reads the user's `usage` rollup rows for the CURRENT BILLING PERIOD in one
// query — today's row (requests + cost) and the period-to-date cost sum — and
// compares against three caps:
//   • a global daily request count (QUOTA.dailyRequests),
//   • a PER-PLAN daily cost ceiling (PLANS.*.dailyCostUsd — Free $1 / Pro $2 /
//     Max $4; QUOTA.dailyCostUsd only backstops a plan without one) — a bad DAY,
//   • a PER-PLAN monthly cost ceiling (PLANS.*.monthlyCostUsd — Pro $12 /
//     Max $22, Free none) — a bad PERIOD, reset on the subscriber's own
//     renewal date (planGate.currentPeriodStart — the same boundary the
//     premium credit pool resets on, shared so both land together; falls back
//     to the calendar month for an account with no billing_periods row).
// The plan comes from planGate's 30s-cached lookup, the same one every other
// gate uses. The row is cached per user for 30s so the hot path doesn't pay a
// DB read on every request — a user can overshoot by at most 30s of traffic,
// which is fine for a cap whose job is stopping runaway loops, not penny-exact
// billing. Fails CLOSED when the usage can't be read (CLAUDE.md invariant 1:
// never hand out billable capacity on an unread quota): the request is
// refused with a "try again" and the failure is NOT cached, so the next
// request re-reads. It used to fail open, so a database hiccup handed every
// user unmetered AI for 30 s at a time (2026-10-05 review).
//
// On the user's own AI key (ADR 0022) the two COST ceilings do not apply:
// they guard QuickMind's spend, and that request's AI is the user's. The
// request-count cap still does: it is an abuse guard, not a cost one. The
// context is the same one that chose the key (llmAuth), so the two cannot
// disagree: a request that skips the ceilings is one whose AI cannot run on
// QuickMind's key.
const _QUOTA_CACHE_TTL_MS = 30_000;
const QUOTA_UNAVAILABLE_REASON = "We couldn't check your usage just now. Try again in a moment.";
const _quotaCache = new Map(); // userId → { at, requests, costUsd, monthCostUsd }

async function checkQuota(userId) {
  if (!userId) return { ok: true };
  // Lazy: planGate has no dependency back on this module, but keep load order
  // indifferent all the same.
  const { getUserPlan, premiumAllowance, currentPeriodStart } = require('./planGate');
  const planName = await getUserPlan(userId);
  const userPaid = paidByUser();
  const costCap = userPaid ? 0 : dailyCostCapUsd(planName);
  let monthCap = userPaid ? 0 : monthlyCostCapUsd(planName);
  // Bought credits raise the period's ceiling by what they cost us to serve —
  // someone who paid for capacity is never stopped by a guard meant for people
  // who did not. (Cost, not price: the ceiling is about our spend.)
  if (monthCap) {
    try {
      const a = await premiumAllowance(userId, planName);
      monthCap += (a.topupIn || 0) * (CREDITS.usdPerCredit || 0.0025);
    } catch { /* fail open on the allowance read — the base ceiling still applies */ }
  }
  if (!QUOTA.dailyRequests && !costCap && !monthCap) return { ok: true };

  const now = Date.now();
  let row = _quotaCache.get(userId);
  if (!row || now - row.at > _QUOTA_CACHE_TTL_MS) {
    try {
      const periodStart = await currentPeriodStart(userId);
      const res = await pool.query(
        `SELECT
           COALESCE(SUM(CASE WHEN date = CURRENT_DATE THEN ai_requests END), 0)  AS ai_requests,
           COALESCE(SUM(CASE WHEN date = CURRENT_DATE THEN est_cost_usd END), 0) AS est_cost_usd,
           COALESCE(SUM(est_cost_usd), 0)                                        AS month_cost_usd
         FROM usage
         WHERE user_id = $1 AND date >= $2::date`,
        [userId, periodStart]
      );
      const r = res.rows[0];
      row = { at: now, requests: Number(r?.ai_requests || 0), costUsd: Number(r?.est_cost_usd || 0), monthCostUsd: Number(r?.month_cost_usd || 0) };
    } catch (e) {
      logger.warn('quota', `checkQuota read failed (refusing request): ${e.message}`);
      return { ok: false, code: 'quota_unavailable', reason: QUOTA_UNAVAILABLE_REASON };
    }
    // Crude bound so the cache can't grow without limit across many users.
    if (_quotaCache.size > 10_000) _quotaCache.clear();
    _quotaCache.set(userId, row);
  }

  if (QUOTA.dailyRequests && row.requests >= QUOTA.dailyRequests) {
    logger.warn('quota', `user ${userId} hit daily request cap (${row.requests}/${QUOTA.dailyRequests})`);
    return { ok: false, reason: `Daily request limit reached (${QUOTA.dailyRequests}/day). It resets at midnight UTC.` };
  }
  if (costCap && row.costUsd >= costCap) {
    logger.warn('quota', `user ${userId} (${planName}) hit daily cost cap ($${row.costUsd.toFixed(2)}/$${costCap})`);
    return { ok: false, reason: 'Daily usage limit reached. It resets at midnight UTC — reach out if you genuinely need more.' };
  }
  if (monthCap && row.monthCostUsd >= monthCap) {
    logger.warn('quota', `user ${userId} (${planName}) hit monthly cost cap ($${row.monthCostUsd.toFixed(2)}/$${monthCap})`);
    return { ok: false, reason: 'This billing period\'s usage limit reached. It resets on your renewal date — reach out if you genuinely need more.' };
  }
  return { ok: true };
}

module.exports = {
  estimateTokens, llmCostUsd, sttCostUsd, embeddingCostUsd, ttsCostUsd,
  recordUsage, recordEvent, meterLLM, meterEmbedding, meterSTT, meterTTS, checkQuota,
  startTxn, runInTxn, trackTxn, flushTxn,
};
