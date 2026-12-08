
const { AsyncLocalStorage } = require('async_hooks');
const { randomUUID } = require('crypto');
const { pool } = require('./db');
const { PRICING, QUOTA, CREDITS, costToCredits, isPremiumModel, dailyCostCapUsd, monthlyCostCapUsd } = require('./config');
const { paidByUser, payerOf } = require('./llmAuth');
const logger = require('./logger');

const PAYERS = new Set(['quickmind', 'user', 'company']);

const _txn = new AsyncLocalStorage();

function startTxn(meta = {}) {
  const store = { id: randomUUID(), meta, entries: [], pending: [], startedAt: Date.now() };
  _txn.enterWith(store);
  return store;
}
async function runInTxn(meta, fn) {
  const store = { id: (meta && meta.txnId) || randomUUID(), meta, entries: [], pending: [], startedAt: Date.now() };
  try {
    return await _txn.run(store, fn);
  } finally {
    await flushTxn(store).catch(() => {});
  }
}
function _txnId() {
  const s = _txn.getStore();
  return s ? s.id : null;
}
function currentTxn() {
  return _txn.getStore() || null;
}
function _ledger(fn) {
  try { fn(require('./usageLedger')); } catch { }
}
function _txnUserId() {
  const s = _txn.getStore();
  return (s && s.meta && s.meta.userId) || null;
}
function _txnAdd(endpoint, costUsd, extra) {
  const s = _txn.getStore();
  if (s) s.entries.push({ endpoint: endpoint || 'llm', costUsd: costUsd || 0, ...extra });
}
function trackTxn(promise) {
  const s = _txn.getStore();
  if (s && promise && typeof promise.then === 'function') s.pending.push(Promise.resolve(promise).catch(() => {}));
  return promise;
}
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

  if (s.meta.userId && !s._persisted && s.entries.length) {
    s._persisted = true;
    const totalCredits   = s.entries.reduce((a, e) => a + (e.credits || 0), 0);
    const premiumCredits = s.entries.reduce((a, e) => a + (e.isPremium ? (e.credits || 0) : 0), 0);
    const userCost       = s.entries.reduce((a, e) => a + (e.userCostUsd || 0), 0);
    const models = [...new Set(s.entries.map(e => e.model).filter(Boolean))];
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

function estimateTokens(text) {
  if (!text) return 0;
  const s = typeof text === 'string' ? text : String(text);
  return Math.ceil(s.length / (PRICING.charsPerToken || 4));
}

const _unpricedWarned = new Set();
function llmCostUsd(model, inputTokens, outputTokens) {
  const rate = PRICING.tokensPerMillionUsd[model];
  if (!rate && model && !_unpricedWarned.has(model)) {
    _unpricedWarned.add(model);
    logger.warn('cost', `model "${model}" missing from PRICING.tokensPerMillionUsd — billing at default ($${PRICING.defaultTokensPerMillionUsd.input}/$${PRICING.defaultTokensPerMillionUsd.output} per 1M)`);
  }
  const r = rate || PRICING.defaultTokensPerMillionUsd;
  return ((inputTokens || 0) * r.input + (outputTokens || 0) * r.output) / 1_000_000;
}

function sttCostUsd(seconds, kind = 'batch') {
  const rate = kind === 'streaming' ? PRICING.sttStreamPerMinuteUsd : PRICING.sttBatchPerMinuteUsd;
  return ((seconds || 0) / 60) * rate;
}

function embeddingCostUsd(tokens) {
  return ((tokens || 0) * PRICING.embeddingPerMillionUsd) / 1_000_000;
}

function ttsCostUsd(chars) {
  return ((chars || 0) / 1000) * (PRICING.ttsPerThousandCharsUsd || 0);
}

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

function meterLLM(userId, m = {}) {
  const u = m.usage || null;
  const realIn  = u && Number.isFinite(Number(u.prompt_tokens))     ? Number(u.prompt_tokens)     : null;
  const realOut = u && Number.isFinite(Number(u.completion_tokens)) ? Number(u.completion_tokens) : null;
  const cachedTokens = Number(u?.prompt_tokens_details?.cached_tokens) || 0;

  const inputTokens = realIn != null
    ? realIn
    : (m.inputTokens != null ? m.inputTokens : estimateTokens(m.inputText)) +
      (m.images || 0) * PRICING.visionTokensPerImage;
  const outputTokens = realOut != null
    ? realOut
    : (m.outputTokens != null ? m.outputTokens : estimateTokens(m.outputText));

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

  const payer = PAYERS.has(m.paidBy) ? m.paidBy : payerOf();
  _ledger((L) => L.recordCall({
    userId, label: m.endpoint, model: m.model, usage: u, inputTokens, outputTokens, payer,
    durationMs: m.durationMs, firstMs: m.firstMs, thinkingTokens: m.thinkingTokens, status: m.status,
  }));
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

function _activity(call) {
  try { require('./companyActivity').addUsage(call); } catch { }
}

function meterEmbedding(userId, { endpoint = 'embedding', tokens = 0, local = false } = {}) {
  const uid = userId || _txnUserId();
  const costUsd = local ? 0 : embeddingCostUsd(tokens);
  const credits = costToCredits(costUsd);
  logger.info('cost', `[${endpoint}] embed_tokens=${tokens} $=${costUsd.toFixed(5)} cr=${credits}`);
  _ledger((L) => L.recordEmbedding({ userId: uid, label: endpoint, tokens, local }));
  recordUsage(uid, { embeddingTokens: tokens, costUsd });
  recordEvent(uid, { kind: 'embedding', endpoint, inputTokens: tokens, costUsd, credits, isPremium: false });
  _txnAdd(endpoint, costUsd, { credits, isPremium: false });
  return { costUsd };
}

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

function meterTTS(userId, chars, { endpoint = 'tts' } = {}) {
  const costUsd = ttsCostUsd(chars);
  const credits = costToCredits(costUsd);
  logger.info('cost', `[${endpoint}] tts_chars=${chars || 0} $=${costUsd.toFixed(5)} cr=${credits}`);
  recordUsage(userId, { costUsd });
  recordEvent(userId, { kind: 'tts', endpoint, images: 0, costUsd, credits, isPremium: false });
  _txnAdd(endpoint, costUsd, { credits, isPremium: false });
  return { costUsd };
}

const _QUOTA_CACHE_TTL_MS = 30_000;
const QUOTA_UNAVAILABLE_REASON = "We couldn't check your usage just now. Try again in a moment.";
const _quotaCache = new Map();

async function checkQuota(userId) {
  if (!userId) return { ok: true };
  const { getUserPlan, premiumAllowance, currentPeriodStart } = require('./planGate');
  const planName = await getUserPlan(userId);
  const userPaid = paidByUser();
  const costCap = userPaid ? 0 : dailyCostCapUsd(planName);
  let monthCap = userPaid ? 0 : monthlyCostCapUsd(planName);
  if (monthCap) {
    try {
      const a = await premiumAllowance(userId, planName);
      monthCap += (a.topupIn || 0) * (CREDITS.usdPerCredit || 0.0025);
    } catch { }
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
  startTxn, runInTxn, trackTxn, flushTxn, currentTxn,
};
