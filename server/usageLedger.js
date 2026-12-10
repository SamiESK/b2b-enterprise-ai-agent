'use strict';

const crypto = require('crypto');
const logger = require('./logger');
const PRICES = require('./usagePrices');

const QUEUE_MAX = 5000;
const BATCH = 200;
const FLUSH_MS = 2000;
const KEEP_MONTHS = 13;
const TOOL_KINDS = Object.freeze(['data_source', 'tool', 'web_search', 'sandbox', 'file', 'code_task']);
const UNMET_KINDS = Object.freeze(['image', 'map_or_drawing', 'diagram', 'file_conversion', 'file_edit', 'web_file', 'audio_video', 'app_action', 'data_source', 'calculation', 'other']);
const ROUTES = Object.freeze({ company: 'company_key', user: 'own_key', quickmind: 'vendor_openrouter' });

const CALL_COLS = ['created_at', 'request_id', 'conversation_id', 'company_id', 'user_id', 'feature', 'label', 'provider', 'route',
  'model_asked', 'model_used', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'thinking_tokens',
  'web_searches', 'token_source', 'duration_ms', 'first_ms', 'status', 'price_version', 'cost_usd'];
const TOOL_COLS = ['created_at', 'request_id', 'conversation_id', 'company_id', 'user_id', 'feature', 'tool_kind', 'source', 'tool',
  'count', 'duration_ms', 'ok', 'bytes', 'cpu_seconds'];

const UNMET_COLS = ['created_at', 'request_id', 'company_id', 'user_id', 'feature', 'kind'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const state = { calls: [], tools: [], unmet: [], timer: null, dropped: 0, flushing: null, db: null, enabled: process.env.USAGE_LEDGER !== 'off' };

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

function _waiting() {
  return state.calls.length + state.tools.length + state.unmet.length;
}

function _enqueue(list, row) {
  if (!state.enabled) return;
  if (_waiting() >= QUEUE_MAX) {
    state.dropped += 1;
    if (state.dropped === 1 || state.dropped % 500 === 0) logger.warn('usage-ledger', `queue full: ${state.dropped} row(s) not recorded`);
    return;
  }
  list.push(row);
  if (_waiting() >= BATCH) { flush().catch(() => {}); return; }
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
      company_id: _uuid(c.companyId) || ctx.companyId,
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

function recordEmbedding({ userId, companyId = null, label = 'embedding', tokens = 0, local = true } = {}) {
  recordCall({ userId, companyId, label, model: local ? 'embedding' : 'embedding-remote', inputTokens: tokens, outputTokens: 0, local });
}

function recordTool(t = {}) {
  try {
    const kind = TOOL_KINDS.includes(t.kind) ? t.kind : 'tool';
    const ctx = context();
    _enqueue(state.tools, {
      created_at: new Date(),
      request_id: ctx.requestId,
      conversation_id: ctx.conversationId,
      company_id: _uuid(t.companyId) || ctx.companyId,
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

function unmetKind(v) {
  const k = String(v == null ? '' : v).trim().toLowerCase();
  if (!k || k === 'none') return null;
  return UNMET_KINDS.includes(k) ? k : 'other';
}

function recordUnmet(u = {}) {
  try {
    const kind = unmetKind(u.kind);
    if (!kind) return;
    const ctx = context();
    _enqueue(state.unmet, {
      created_at: new Date(),
      request_id: ctx.requestId,
      company_id: _uuid(u.companyId) || ctx.companyId,
      user_id: _uuid(u.userId) || ctx.userId,
      feature: ctx.feature,
      kind,
    });
  } catch (e) {
    logger.warn('usage-ledger', `unmet request not recorded: ${e.message}`);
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
    let n = 0;
    const seen = new Set();
    const stack = [v];
    while (stack.length) {
      const x = stack.pop();
      if (x == null) { n += 4; continue; }
      if (typeof x === 'string') { n += Buffer.byteLength(x) + 2; continue; }
      if (typeof x === 'number' || typeof x === 'bigint') { n += String(x).length; continue; }
      if (typeof x === 'boolean') { n += x ? 4 : 5; continue; }
      if (Buffer.isBuffer(x) || ArrayBuffer.isView(x)) { n += x.byteLength; continue; }
      if (typeof x !== 'object' || seen.has(x)) continue;
      seen.add(x);
      if (x instanceof Date) { n += 26; continue; }
      if (Array.isArray(x)) { n += 2 + Math.max(0, x.length - 1); for (const e of x) stack.push(e); continue; }
      const keys = Object.keys(x);
      n += 2 + Math.max(0, keys.length - 1);
      for (const k of keys) { n += Buffer.byteLength(k) + 3; stack.push(x[k]); }
    }
    return n;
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
  const unmet = state.unmet.splice(0, BATCH);
  if (!calls.length && !tools.length && !unmet.length) return;
  const db = _db();
  state.flushing = (async () => {
    try { await _insert('usage_calls', CALL_COLS, calls, db); } catch (e) { logger.warn('usage-ledger', `${calls.length} call row(s) not saved: ${e.message}`); }
    try { await _insert('usage_tool_calls', TOOL_COLS, tools, db); } catch (e) { logger.warn('usage-ledger', `${tools.length} tool row(s) not saved: ${e.message}`); }
    try { await _insert('usage_unmet', UNMET_COLS, unmet, db); } catch (e) { logger.warn('usage-ledger', `${unmet.length} unmet request row(s) not saved: ${e.message}`); }
  })();
  try { await state.flushing; } finally { state.flushing = null; }
  if (_waiting()) await flush();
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
                                     cache_read_tokens, cache_write_tokens, web_searches, cost_usd, unpriced_rows, failed_rows, duration_ms, bytes, cpu_seconds)
       SELECT date_trunc('month', created_at)::date, COALESCE(company_id::text, ''), 'call', COALESCE(feature, ''), COALESCE(label, ''),
              COALESCE(provider, ''), COALESCE(route, ''), COALESCE(model_used, ''), '', COUNT(*), SUM(input_tokens), SUM(output_tokens),
              SUM(cache_read_tokens), SUM(cache_write_tokens), SUM(web_searches), COALESCE(SUM(cost_usd), 0),
              COUNT(*) FILTER (WHERE cost_usd IS NULL), COUNT(*) FILTER (WHERE status <> 'ok'), COALESCE(SUM(duration_ms), 0), 0, 0
         FROM usage_calls WHERE created_at < $1 GROUP BY 1, 2, 4, 5, 6, 7, 8
       ON CONFLICT (month, company_id, kind, feature, label, provider, route, model, tool) DO UPDATE SET
         rows = m.rows + EXCLUDED.rows, input_tokens = m.input_tokens + EXCLUDED.input_tokens, output_tokens = m.output_tokens + EXCLUDED.output_tokens,
         cache_read_tokens = m.cache_read_tokens + EXCLUDED.cache_read_tokens, cache_write_tokens = m.cache_write_tokens + EXCLUDED.cache_write_tokens,
         web_searches = m.web_searches + EXCLUDED.web_searches, cost_usd = m.cost_usd + EXCLUDED.cost_usd,
         unpriced_rows = m.unpriced_rows + EXCLUDED.unpriced_rows, failed_rows = m.failed_rows + EXCLUDED.failed_rows,
         duration_ms = m.duration_ms + EXCLUDED.duration_ms`,
      [at]
    );
    await client.query(
      `INSERT INTO usage_monthly AS m (month, company_id, kind, feature, label, provider, route, model, tool, rows, input_tokens, output_tokens,
                                     cache_read_tokens, cache_write_tokens, web_searches, cost_usd, unpriced_rows, failed_rows, duration_ms, bytes, cpu_seconds)
       SELECT date_trunc('month', created_at)::date, COALESCE(company_id::text, ''), 'tool', COALESCE(feature, ''), tool_kind, COALESCE(source, ''),
              '', '', COALESCE(tool, ''), SUM(count), 0, 0, 0, 0, 0, 0, 0, COUNT(*) FILTER (WHERE NOT ok), COALESCE(SUM(duration_ms), 0),
              COALESCE(SUM(bytes), 0), COALESCE(SUM(cpu_seconds), 0)
         FROM usage_tool_calls WHERE created_at < $1 GROUP BY 1, 2, 4, 5, 6, 9
       ON CONFLICT (month, company_id, kind, feature, label, provider, route, model, tool) DO UPDATE SET
         rows = m.rows + EXCLUDED.rows, failed_rows = m.failed_rows + EXCLUDED.failed_rows, duration_ms = m.duration_ms + EXCLUDED.duration_ms,
         bytes = m.bytes + EXCLUDED.bytes, cpu_seconds = m.cpu_seconds + EXCLUDED.cpu_seconds`,
      [at]
    );
    const a = await client.query('DELETE FROM usage_calls WHERE created_at < $1', [at]);
    const b = await client.query('DELETE FROM usage_tool_calls WHERE created_at < $1', [at]);
    await client.query('DELETE FROM usage_unmet WHERE created_at < $1', [at]);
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
    'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'web_searches', 'cost_usd', 'unpriced_rows', 'failed_rows',
    'duration_ms', 'bytes', 'cpu_seconds'] },
});

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const EXPORT_FETCH = 1000;
const EXPORT_IDLE_MS = 60000;

function _bad(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function _day(s) {
  if (!DAY_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s ? d : null;
}

function range({ month, from, to } = {}) {
  if (month) {
    if (!MONTH_RE.test(month)) throw _bad('month must look like 2026-12');
    if (from || to) throw _bad('give either a month or from and to days');
    const [y, m] = month.split('-').map(Number);
    return { from: new Date(Date.UTC(y, m - 1, 1)), to: new Date(Date.UTC(y, m, 1)) };
  }
  const start = from ? _day(from) : null;
  const last = to ? _day(to) : null;
  if (!start || !last) throw _bad('give a month (2026-12) or from and to days (2026-12-01)');
  const end = new Date(last.getTime() + 86400000);
  if (!(start < end)) throw _bad('from must be before to');
  const limit = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + KEEP_MONTHS, start.getUTCDate()));
  if (end > limit) throw _bad(`the period can be at most ${KEEP_MONTHS} months`);
  return { from: start, to: end };
}

function _company(v) {
  if (v == null || v === '') return null;
  const id = _uuid(v);
  if (!id) throw _bad('company must be a company id');
  return id.toLowerCase();
}

async function openExport(kind, opts = {}, { db = _db() } = {}) {
  const spec = EXPORT[kind];
  if (!spec) throw _bad('kind must be calls, tools or monthly');
  const r = range(opts);
  const company = _company(opts.company);
  await flush().catch(() => {});
  const key = await secret({ db });
  const timeCol = kind === 'monthly' ? 'month' : 'created_at';
  const params = [r.from, r.to];
  let where = `${timeCol} >= $1 AND ${timeCol} < $2`;
  if (company) { params.push(company); where += kind === 'monthly' ? ' AND company_id = $3' : ' AND company_id = $3::uuid'; }
  const sql = `SELECT ${spec.cols.join(', ')} FROM ${spec.table} WHERE ${where} ORDER BY ${timeCol}`;
  const head = spec.cols.map((c) => (c === 'user_id' ? 'user_code' : c));
  const line = (row) => spec.cols.map((c) => csvCell(c === 'user_id' ? anonymous(row.user_id, key) : row[c])).join(',');
  const out = { from: r.from, to: r.to, company, rows: 0 };
  out.chunks = async function* chunks() {
    yield `${head.join(',')}\n`;
    const client = typeof db.connect === 'function' ? await db.connect() : db;
    let open = false;
    let failed = false;
    try {
      await client.query('BEGIN READ ONLY');
      open = true;
      await client.query(`DECLARE usage_export NO SCROLL CURSOR FOR ${sql}`, params);
      for (;;) {
        const { rows } = await client.query(`FETCH ${EXPORT_FETCH} FROM usage_export`);
        if (!rows || !rows.length) break;
        out.rows += rows.length;
        yield `${rows.map(line).join('\n')}\n`;
        if (rows.length < EXPORT_FETCH) break;
      }
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      if (open) { try { await client.query(failed ? 'ROLLBACK' : 'COMMIT'); } catch { } }
      if (client !== db && client.release) client.release();
    }
  };
  return out;
}

async function exportCsv(kind, opts = {}, deps = {}) {
  const ex = await openExport(kind, opts, deps);
  let csv = '';
  for await (const c of ex.chunks()) csv += c;
  return { csv, rows: ex.rows, from: ex.from, to: ex.to, company: ex.company };
}

async function _settle() {
  if (state.flushing) await state.flushing.catch(() => {});
}

function _drop(test) {
  state.calls = state.calls.filter((r) => !test(r));
  state.tools = state.tools.filter((r) => !test(r));
  state.unmet = state.unmet.filter((r) => !test(r));
}

async function forgetUser(userId, { db = _db() } = {}) {
  const id = _uuid(userId);
  if (!id) return { calls: 0, tools: 0 };
  _drop((r) => r.user_id === id);
  await _settle();
  const a = await db.query('DELETE FROM usage_calls WHERE user_id = $1', [id]);
  const b = await db.query('DELETE FROM usage_tool_calls WHERE user_id = $1', [id]);
  await db.query('DELETE FROM usage_unmet WHERE user_id = $1', [id]);
  return { calls: (a && a.rowCount) || 0, tools: (b && b.rowCount) || 0 };
}

async function unlinkUser(userId, { conversationId = null, person = false, db = _db() } = {}) {
  const id = _uuid(userId);
  if (!id) return { calls: 0, tools: 0 };
  const conv = conversationId == null ? null : String(conversationId);
  for (const r of state.calls.concat(state.tools)) {
    if (r.user_id !== id) continue;
    if (conv != null && r.conversation_id !== conv) continue;
    r.conversation_id = null;
    if (person && conv == null) r.user_id = null;
  }
  await _settle();
  let sql;
  let params;
  if (conv != null) { sql = 'SET conversation_id = NULL WHERE user_id = $1 AND conversation_id = $2'; params = [id, conv]; }
  else if (person) { sql = 'SET conversation_id = NULL, user_id = NULL WHERE user_id = $1'; params = [id]; }
  else { sql = 'SET conversation_id = NULL WHERE user_id = $1 AND conversation_id IS NOT NULL'; params = [id]; }
  const a = await db.query(`UPDATE usage_calls ${sql}`, params);
  const b = await db.query(`UPDATE usage_tool_calls ${sql}`, params);
  if (person && conv == null) {
    for (const r of state.unmet) if (r.user_id === id) r.user_id = null;
    await db.query('UPDATE usage_unmet SET user_id = NULL WHERE user_id = $1', [id]);
  }
  return { calls: (a && a.rowCount) || 0, tools: (b && b.rowCount) || 0 };
}

async function forgetCompany(companyId, { db = _db() } = {}) {
  const id = _uuid(companyId);
  if (!id) return { calls: 0, tools: 0 };
  _drop((r) => r.company_id === id);
  await _settle();
  const a = await db.query('DELETE FROM usage_calls WHERE company_id = $1', [id]);
  const b = await db.query('DELETE FROM usage_tool_calls WHERE company_id = $1', [id]);
  await db.query('DELETE FROM usage_unmet WHERE company_id = $1', [id]);
  return { calls: (a && a.rowCount) || 0, tools: (b && b.rowCount) || 0 };
}

function _queued() {
  return Boolean(state.flushing || _waiting());
}

async function drain(ms = 3000) {
  const end = Date.now() + ms;
  while (_queued() && Date.now() < end) {
    let timer;
    const late = new Promise((r) => { timer = setTimeout(r, Math.max(0, end - Date.now())); if (timer.unref) timer.unref(); });
    try { await Promise.race([(state.flushing || flush()).catch(() => {}), late]); } finally { clearTimeout(timer); }
  }
  return !_queued();
}

async function pipeExport(ex, res, { idleMs = EXPORT_IDLE_MS } = {}) {
  let gone = false;
  const onClose = () => { gone = true; };
  res.on('close', onClose);
  const room = () => new Promise((resolve) => {
    let timer = null;
    const done = (ok) => {
      clearTimeout(timer);
      res.removeListener('drain', onDrain);
      res.removeListener('close', onEnd);
      resolve(ok);
    };
    const onDrain = () => done(true);
    const onEnd = () => done(true);
    timer = setTimeout(() => done(false), idleMs);
    if (timer.unref) timer.unref();
    res.once('drain', onDrain);
    res.once('close', onEnd);
  });
  let outcome = 'done';
  try {
    for await (const chunk of ex.chunks()) {
      if (gone) { outcome = 'gone'; break; }
      if (!res.write(chunk) && !(await room())) { outcome = 'idle'; break; }
      if (gone) { outcome = 'gone'; break; }
    }
  } finally {
    res.removeListener('close', onClose);
  }
  if (outcome === 'done') res.end();
  else if (!res.destroyed) res.destroy();
  return { outcome, rows: ex.rows };
}

function _reset(db = null) {
  if (state.timer) clearTimeout(state.timer);
  Object.assign(state, { calls: [], tools: [], unmet: [], timer: null, dropped: 0, flushing: null, db, enabled: true });
}

module.exports = {
  recordCall, recordEmbedding, recordTool, recordUnmet, unmetKind, setConversation, flush, drain, rollUp, openExport, exportCsv, pipeExport, forgetUser, unlinkUser, forgetCompany, anonymous, secret,
  tokensOf, routeOf, context, sizeOf, csvCell, range, TOOL_KINDS, UNMET_KINDS, UNMET_COLS, KEEP_MONTHS, QUEUE_MAX, EXPORT_IDLE_MS, CALL_COLS, TOOL_COLS, _state: state, _reset,
};
