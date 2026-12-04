'use strict';

const crypto = require('crypto');
const logger = require('./logger');
const PRICES = require('./usagePrices');

const QUEUE_MAX = 5000;
const BATCH = 200;
const FLUSH_MS = 2000;
const KEEP_MONTHS = 13;
const TOOL_KINDS = Object.freeze(['data_source', 'tool', 'web_search', 'sandbox', 'file']);
const ROUTES = Object.freeze({ company: 'company_key', user: 'own_key', quickmind: 'vendor_openrouter' });

const CALL_COLS = ['created_at', 'request_id', 'conversation_id', 'company_id', 'user_id', 'feature', 'label', 'provider', 'route',
  'model_asked', 'model_used', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'thinking_tokens',
  'web_searches', 'token_source', 'duration_ms', 'first_ms', 'status', 'price_version', 'cost_usd'];
const TOOL_COLS = ['created_at', 'request_id', 'conversation_id', 'company_id', 'user_id', 'feature', 'tool_kind', 'source', 'tool',
  'count', 'duration_ms', 'ok', 'bytes', 'cpu_seconds'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const state = { calls: [], tools: [], timer: null, dropped: 0, flushing: null, db: null, enabled: process.env.USAGE_LEDGER !== 'off' };

function _db() {
  return state.db || require('./db').pool;
}

function _uuid(v) {
  return typeof v === 'string' && UUID_RE.test(v) ? v : null;
}

function _int(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 2147483647) : 0;
}

function _intOrNull(v) {
  return v == null || v === '' || !Number.isFinite(Number(v)) ? null : _int(v);
}

function _name(v, n = 80) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return s ? s.slice(0, n) : null;
}

function _auth() {
  try { return require('./llmAuth').currentLlmAuth(); } catch { return null; }
}

function context() {
  let txn = null; let act = null;
  try { txn = require('./usageMeter').currentTxn(); } catch { }
  try { act = require('./companyActivity').context(); } catch { }
  const auth = _auth();
  const meta = (txn && txn.meta) || {};
  return {
    requestId: _uuid(txn && txn.id),
    conversationId: _name(meta.conversationId, 120),
    companyId: _uuid((act && act.companyId) || (auth && auth.companyId)),
    feature: _name((act && act.feature) || meta.feature || meta.kind || meta.label, 40),
    userId: _uuid(meta.userId),
  };
}

function routeOf(model, payer) {
  const auth = _auth();
  const route = ROUTES[payer] || 'vendor_openrouter';
  try {
    const { auth: a, direct } = require('./llmAuth').routeFor(auth, model);
    if (direct) {
      const used = require('./llmModels').directModel(direct, model).native;
      return { provider: direct, route: a && a.owner === 'company' ? 'company_key' : 'own_key', modelUsed: used, priceProvider: direct, priceModel: used };
    }
  } catch { }
  const s = String(model || '');
  const prefix = s.includes('/') ? s.split('/')[0].toLowerCase() : null;
  let priceModel = null;
  try { priceModel = prefix ? require('./llmModels').nativeId(prefix, s) : null; } catch { }
  return { provider: 'openrouter', route, modelUsed: s || null, priceProvider: prefix, priceModel };
}

function tokensOf(usage, fallback = {}) {
  const u = usage || null;
  const prompt = u && Number.isFinite(Number(u.prompt_tokens)) ? Number(u.prompt_tokens) : null;
  if (prompt == null) {
    return {
      input: _int(fallback.inputTokens), output: _int(fallback.outputTokens), cacheRead: 0, cacheWrite: 0,
      webSearches: 0, source: 'estimate',
    };
  }
  const d = u.prompt_tokens_details || {};
  const cacheRead = _int(d.cached_tokens);
  const cacheWrite = _int(d.cache_write_tokens);
  return {
    input: Math.max(0, _int(prompt) - cacheRead - cacheWrite),
    output: _int(u.completion_tokens),
    cacheRead, cacheWrite,
    webSearches: _int(u.web_search_requests),
    source: 'provider',
  };
}

function _enqueue(list, row) {
  if (!state.enabled) return;
  if (state.calls.length + state.tools.length >= QUEUE_MAX) {
    state.dropped += 1;
    if (state.dropped === 1 || state.dropped % 500 === 0) logger.warn('usage-ledger', `queue full: ${state.dropped} row(s) not recorded`);
    return;
  }
  list.push(row);
  if (state.calls.length + state.tools.length >= BATCH) { flush().catch(() => {}); return; }
  if (!state.timer) {
    state.timer = setTimeout(() => { state.timer = null; flush().catch(() => {}); }, FLUSH_MS);
    if (state.timer.unref) state.timer.unref();
  }
}

function recordCall(c = {}) {
  try {
    const ctx = context();
    const r = routeOf(c.model, c.payer);
    const t = tokensOf(c.usage, c);
    const version = PRICES.current();
    const cost = r.priceProvider && r.priceModel
      ? PRICES.costOf({ provider: r.priceProvider, model: r.priceModel, input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, webSearches: t.webSearches }, version)
      : null;
    const local = c.local === true;
    _enqueue(state.calls, {
      created_at: new Date(),
      request_id: ctx.requestId,
      conversation_id: ctx.conversationId,
      company_id: ctx.companyId,
      user_id: _uuid(c.userId) || ctx.userId,
      feature: ctx.feature,
      label: _name(c.label, 60) || 'llm',
      provider: local ? 'local' : r.provider,
      route: local ? 'local' : r.route,
      model_asked: _name(c.model, 120),
      model_used: local ? _name(c.model, 120) : _name(r.modelUsed, 120),
      input_tokens: t.input,
      output_tokens: t.output,
      cache_read_tokens: t.cacheRead,
      cache_write_tokens: t.cacheWrite,
      thinking_tokens: _intOrNull(c.thinkingTokens),
      web_searches: t.webSearches,
      token_source: t.source,
      duration_ms: _intOrNull(c.durationMs),
      first_ms: _intOrNull(c.firstMs),
      status: _name(c.status, 20) || 'ok',
      price_version: version.version,
      cost_usd: local ? 0 : cost,
    });
    if (t.webSearches > 0) recordTool({ kind: 'web_search', source: r.provider, tool: 'web_search', count: t.webSearches, ok: true });
  } catch (e) {
    logger.warn('usage-ledger', `call not recorded: ${e.message}`);
  }
}

function recordEmbedding({ userId, label = 'embedding', tokens = 0, local = true } = {}) {
  recordCall({ userId, label, model: local ? 'embedding' : 'embedding-remote', inputTokens: tokens, outputTokens: 0, local });
}

function recordTool(t = {}) {
  try {
    const kind = TOOL_KINDS.includes(t.kind) ? t.kind : 'tool';
    const ctx = context();
    _enqueue(state.tools, {
      created_at: new Date(),
      request_id: ctx.requestId,
      conversation_id: ctx.conversationId,
      company_id: ctx.companyId,
      user_id: _uuid(t.userId) || ctx.userId,
      feature: ctx.feature,
      tool_kind: kind,
      source: _name(t.source, 80),
      tool: _name(t.tool, 120),
      count: Math.max(1, _int(t.count || 1)),
      duration_ms: _intOrNull(t.durationMs),
      ok: t.ok !== false,
      bytes: _intOrNull(t.bytes),
      cpu_seconds: t.cpuSeconds == null || !Number.isFinite(Number(t.cpuSeconds)) ? null : Number(t.cpuSeconds),
    });
  } catch (e) {
    logger.warn('usage-ledger', `tool use not recorded: ${e.message}`);
  }
}

function setConversation(txn, conversationId) {
  try {
    const conv = _name(conversationId, 120);
    const id = _uuid(txn && txn.id);
    if (!conv || !id) return;
    txn.meta.conversationId = conv;
    for (const r of state.calls) if (r.request_id === id && !r.conversation_id) r.conversation_id = conv;
    for (const r of state.tools) if (r.request_id === id && !r.conversation_id) r.conversation_id = conv;
    if (!state.enabled) return;
    const db = _db();
    for (const t of ['usage_calls', 'usage_tool_calls']) {
      Promise.resolve(db.query(`UPDATE ${t} SET conversation_id = $2 WHERE request_id = $1 AND conversation_id IS NULL`, [id, conv]))
        .catch((e) => logger.warn('usage-ledger', `chat id not added: ${e.message}`));
    }
  } catch { }
}

function sizeOf(v) {
  try {
    if (v == null) return 0;
    if (typeof v === 'string') return Buffer.byteLength(v);
    if (Buffer.isBuffer(v)) return v.length;
    return Buffer.byteLength(JSON.stringify(v));
  } catch { return null; }
}

async function _insert(table, cols, rows, db) {
  if (!rows.length) return;
  const vals = []; const groups = [];
  for (const r of rows) {
    const ph = cols.map((c) => { vals.push(r[c]); return `$${vals.length}`; });
    groups.push(`(${ph.join(', ')})`);
  }
  await db.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES ${groups.join(', ')}`, vals);
}

async function flush() {
  if (state.flushing) return state.flushing;
  if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  const calls = state.calls.splice(0, BATCH);
  const tools = state.tools.splice(0, BATCH);
  if (!calls.length && !tools.length) return;
  const db = _db();
  state.flushing = (async () => {
    try { await _insert('usage_calls', CALL_COLS, calls, db); } catch (e) { logger.warn('usage-ledger', `${calls.length} call row(s) not saved: ${e.message}`); }
    try { await _insert('usage_tool_calls', TOOL_COLS, tools, db); } catch (e) { logger.warn('usage-ledger', `${tools.length} tool row(s) not saved: ${e.message}`); }
  })();
  try { await state.flushing; } finally { state.flushing = null; }
  if (state.calls.length || state.tools.length) await flush();
}

async function rollUp({ db = _db(), months = KEEP_MONTHS } = {}) {
  const client = typeof db.connect === 'function' ? await db.connect() : db;
  const release = () => { if (client !== db && client.release) client.release(); };
  try {
    await client.query('BEGIN');
    const cut = await client.query(`SELECT date_trunc('month', NOW() - make_interval(months => $1)) AS at`, [months]);
    const at = cut.rows[0].at;
    await client.query(
      `INSERT INTO usage_monthly AS m (month, company_id, kind, feature, label, provider, route, model, tool, rows, input_tokens, output_tokens,
                                     cache_read_tokens, cache_write_tokens, web_searches, cost_usd, unpriced_rows, duration_ms, bytes, cpu_seconds)
       SELECT date_trunc('month', created_at)::date, COALESCE(company_id::text, ''), 'call', COALESCE(feature, ''), COALESCE(label, ''),
              COALESCE(provider, ''), COALESCE(route, ''), COALESCE(model_used, ''), '', COUNT(*), SUM(input_tokens), SUM(output_tokens),
              SUM(cache_read_tokens), SUM(cache_write_tokens), SUM(web_searches), COALESCE(SUM(cost_usd), 0),
              COUNT(*) FILTER (WHERE cost_usd IS NULL), COALESCE(SUM(duration_ms), 0), 0, 0
         FROM usage_calls WHERE created_at < $1 GROUP BY 1, 2, 4, 5, 6, 7, 8
       ON CONFLICT (month, company_id, kind, feature, label, provider, route, model, tool) DO UPDATE SET
         rows = m.rows + EXCLUDED.rows, input_tokens = m.input_tokens + EXCLUDED.input_tokens, output_tokens = m.output_tokens + EXCLUDED.output_tokens,
         cache_read_tokens = m.cache_read_tokens + EXCLUDED.cache_read_tokens, cache_write_tokens = m.cache_write_tokens + EXCLUDED.cache_write_tokens,
         web_searches = m.web_searches + EXCLUDED.web_searches, cost_usd = m.cost_usd + EXCLUDED.cost_usd,
         unpriced_rows = m.unpriced_rows + EXCLUDED.unpriced_rows, duration_ms = m.duration_ms + EXCLUDED.duration_ms`,
      [at]
    );
    await client.query(
      `INSERT INTO usage_monthly AS m (month, company_id, kind, feature, label, provider, route, model, tool, rows, input_tokens, output_tokens,
                                     cache_read_tokens, cache_write_tokens, web_searches, cost_usd, unpriced_rows, duration_ms, bytes, cpu_seconds)
       SELECT date_trunc('month', created_at)::date, COALESCE(company_id::text, ''), 'tool', COALESCE(feature, ''), tool_kind, COALESCE(source, ''),
              '', '', COALESCE(tool, ''), SUM(count), 0, 0, 0, 0, 0, 0, COUNT(*) FILTER (WHERE NOT ok), COALESCE(SUM(duration_ms), 0),
              COALESCE(SUM(bytes), 0), COALESCE(SUM(cpu_seconds), 0)
         FROM usage_tool_calls WHERE created_at < $1 GROUP BY 1, 2, 4, 5, 6, 9
       ON CONFLICT (month, company_id, kind, feature, label, provider, route, model, tool) DO UPDATE SET
         rows = m.rows + EXCLUDED.rows, unpriced_rows = m.unpriced_rows + EXCLUDED.unpriced_rows, duration_ms = m.duration_ms + EXCLUDED.duration_ms,
         bytes = m.bytes + EXCLUDED.bytes, cpu_seconds = m.cpu_seconds + EXCLUDED.cpu_seconds`,
      [at]
    );
    const a = await client.query('DELETE FROM usage_calls WHERE created_at < $1', [at]);
    const b = await client.query('DELETE FROM usage_tool_calls WHERE created_at < $1', [at]);
    await client.query('COMMIT');
    return { calls: a.rowCount || 0, tools: b.rowCount || 0 };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { }
    throw e;
  } finally {
    release();
  }
}

async function secret({ db = _db() } = {}) {
  await db.query('INSERT INTO usage_ledger_secret (id, secret) VALUES (1, $1) ON CONFLICT (id) DO NOTHING', [crypto.randomBytes(32).toString('hex')]);
  const { rows } = await db.query('SELECT secret FROM usage_ledger_secret WHERE id = 1');
  return rows[0].secret;
}

function anonymous(userId, key) {
  if (!userId) return '';
  return `u_${crypto.createHmac('sha256', key).update(String(userId)).digest('hex').slice(0, 16)}`;
}

function csvCell(v) {
  if (v == null) return '';
  const s = v instanceof Date ? v.toISOString() : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const EXPORT = Object.freeze({
  calls: { table: 'usage_calls', cols: CALL_COLS },
  tools: { table: 'usage_tool_calls', cols: TOOL_COLS },
  monthly: { table: 'usage_monthly', cols: ['month', 'company_id', 'kind', 'feature', 'label', 'provider', 'route', 'model', 'tool', 'rows',
    'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'web_searches', 'cost_usd', 'unpriced_rows', 'duration_ms', 'bytes', 'cpu_seconds'] },
});

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function range({ month, from, to } = {}) {
  if (month) {
    if (!MONTH_RE.test(month)) throw Object.assign(new Error('month must look like 2026-12'), { status: 400 });
    const [y, m] = month.split('-').map(Number);
    const start = new Date(Date.UTC(y, m - 1, 1));
    const end = new Date(Date.UTC(y, m, 1));
    return { from: start, to: end };
  }
  if (!from || !to || !DAY_RE.test(from) || !DAY_RE.test(to)) throw Object.assign(new Error('give a month (2026-12) or from and to days (2026-12-01)'), { status: 400 });
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(new Date(`${to}T00:00:00Z`).getTime() + 86400000);
  if (!(start < end)) throw Object.assign(new Error('from must be before to'), { status: 400 });
  return { from: start, to: end };
}

async function exportCsv(kind, opts = {}, { db = _db() } = {}) {
  const spec = EXPORT[kind];
  if (!spec) throw Object.assign(new Error('kind must be calls, tools or monthly'), { status: 400 });
  const r = range(opts);
  await flush().catch(() => {});
  const key = await secret({ db });
  const timeCol = kind === 'monthly' ? 'month' : 'created_at';
  const { rows } = await db.query(
    `SELECT ${spec.cols.join(', ')} FROM ${spec.table} WHERE ${timeCol} >= $1 AND ${timeCol} < $2 ORDER BY ${timeCol}`,
    [r.from, r.to]
  );
  const head = spec.cols.map((c) => (c === 'user_id' ? 'user_code' : c));
  const lines = [head.join(',')];
  for (const row of rows) {
    lines.push(spec.cols.map((c) => csvCell(c === 'user_id' ? anonymous(row.user_id, key) : row[c])).join(','));
  }
  return { csv: `${lines.join('\n')}\n`, rows: rows.length, from: r.from, to: r.to };
}

function _reset(db = null) {
  if (state.timer) clearTimeout(state.timer);
  Object.assign(state, { calls: [], tools: [], timer: null, dropped: 0, flushing: null, db, enabled: true });
}

module.exports = {
  recordCall, recordEmbedding, recordTool, setConversation, flush, rollUp, exportCsv, anonymous, secret, tokensOf, routeOf, context, sizeOf, csvCell, range,
  TOOL_KINDS, KEEP_MONTHS, QUEUE_MAX, CALL_COLS, TOOL_COLS, _state: state, _reset,
};
