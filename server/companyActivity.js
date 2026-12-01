'use strict';

/**
 * companyActivity.js — what a company's people did with its AI, for its
 * admins (ADR 0037, addendum 2026-11-06, phase 3: the activity console).
 *
 * WRITING. `track(feature)` goes in front of every route a person's AI work
 * comes through (a command, chat, MagicDot, dictation, a meeting's notes). For
 * a company's member (req.company, set by companyGate) it records ONE row when
 * the response ends, failures included, stamped with the company then and
 * there (company_requests). It never touches a request from QuickMind's own
 * app: no req.company, no row.
 *
 * What a row holds is details, never content: the feature, the model and the
 * key it ran on, tokens, what the company's keys spent (usageMeter.meterLLM
 * adds each call, addUsage), how long it took and when the first words
 * came, how it ended, the app's version, and the organization's data sources
 * it asked (companyMcp, addSource: name, tool, time, ok). How it ended is read
 * from what the route sent, so no error path needs to remember it:
 *   - an HTTP status of 400 or more, or an SSE `error` event before any
 *     answer text: 'error';
 *   - an `error` event after the answer began, a data source that failed, a
 *     meeting saved without its notes: 'warn';
 *   - the person closed it before the end: 'stopped';
 *   - otherwise 'ok'.
 * An error's text is our server's sentence (cut to 200 characters), never
 * the request's words.
 *
 * READING (routes/enterprise.js, admins only, always their own company):
 * overview, people, requests, changes (companyAudit.js) and CSV, over a range
 * (today, 7 days, this month, 90 days) in the admin's time zone.
 *
 * Also `seen(req)`: each member's app version, platform and update state, and
 * when they were last seen, from the x-qm-app / x-qm-update headers the app
 * sends on every request (at most once every 5 minutes per person).
 */

const { AsyncLocalStorage } = require('async_hooks');
const { pool } = require('./db');
const logger = require('./logger');

const _als = new AsyncLocalStorage();

// A feature's id → what an admin reads. The company's own app calls QuickDot
// MagicDot (ADR 0037), and only a company's admins ever read these.
const FEATURES = Object.freeze({
  command: 'Commands',
  chat: 'Chat',
  // The lean /quickdot endpoint: in a company's app, only a note's transforms
  // (it has no MagicDot since 2026-11-08, ADR 0037 addendum).
  quickdot: 'Note transforms',
  dictation: 'Dictation',
  dictation_cleanup: 'Dictation clean-up',
  meeting: 'Meetings',
});
const STATUSES = Object.freeze(['ok', 'warn', 'error', 'stopped']);
const RANGES = Object.freeze(['today', '7d', 'month', '90d']);
const KEEP_DAYS = 120;
const SEEN_EVERY_MS = 5 * 60 * 1000;
const PAGE = 50;
const CSV_MAX_ROWS = 50000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const short = (s, n = 200) => {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * The app's own description of itself, from its headers:
 *   x-qm-app     "1.0.15 darwin"
 *   x-qm-update  "none" | "checking" | "downloading:1.0.16" | "downloaded:1.0.16" | "failed:1.0.16"
 * Anything else is nothing (an older app sends neither).
 */
function parseApp(req) {
  const get = (h) => String((req && typeof req.get === 'function' && req.get(h)) || '').trim();
  const m = /^(\d+(?:\.\d+){1,3})(?:[ /]([a-z0-9]+))?$/i.exec(get('x-qm-app').slice(0, 64));
  const p = m && m[2] ? m[2].toLowerCase() : null;
  const platform = p === 'darwin' || p === 'mac' ? 'mac' : p === 'win32' || p === 'windows' ? 'windows' : p === 'linux' ? 'linux' : null;
  const u = /^(none|checking|downloading|downloaded|failed)(?::(\d+(?:\.\d+){1,3}))?$/.exec(get('x-qm-update').toLowerCase().slice(0, 40));
  return { version: m ? m[1] : null, platform, update: u ? u[1] : null, updateVersion: u && u[2] ? u[2] : null };
}

/* ── Writing ──────────────────────────────────────────────────────────────── */

// What the route sent, read as it goes. SSE: an answer's text is a `chunk`
// event; a refusal or a failure an `error` event.
function _sniffSse(ctx, chunk) {
  const s = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
  if (!s || s.indexOf('"type":"') < 0) return;
  if (s.indexOf('"type":"chunk"') >= 0) {
    if (!ctx.firstAt) ctx.firstAt = Date.now();
    ctx.sawText = true;
  }
  if (s.indexOf('"type":"error"') < 0) return;
  for (const line of s.split('\n')) {
    if (!line.startsWith('data: ') || line.indexOf('"type":"error"') < 0) continue;
    let e = null;
    try { e = JSON.parse(line.slice(6)); } catch { continue; }
    if (!e || e.type !== 'error') continue;
    if (ctx.sawText) { if (ctx.status === 'ok') ctx.status = 'warn'; } else ctx.status = 'error';
    ctx.errorCode = short(e.code || ctx.errorCode || 'error', 60);
    ctx.errorText = short(e.error || e.message || ctx.errorText || '');
  }
}

function _sniffJson(ctx, statusCode, body) {
  const b = body && typeof body === 'object' ? body : {};
  if (statusCode >= 400) {
    ctx.status = 'error';
    ctx.errorCode = short(b.code || `http_${statusCode}`, 60);
    ctx.errorText = short(b.error || b.message || '');
    return;
  }
  // A meeting saved without its notes (routes/meetings.js summary_failed):
  // the work was done, the AI's part failed.
  if ((b.summary_failed === true || b.summary_error_code) && ctx.status === 'ok') {
    ctx.status = 'warn';
    ctx.errorCode = short(b.summary_error_code || 'summary_failed', 60);
    ctx.errorText = 'The meeting was saved without its notes.';
  }
}

/**
 * Express middleware: record this request for the member's company. `feature`
 * is an id of FEATURES, or (req) → one. Place it after authentication (which
 * sets req.company) and before anything that can refuse the request
 * (withLlmAuth), so refusals are recorded too.
 */
function track(feature, { db = pool } = {}) {
  return function companyActivity(req, res, next) {
    const company = req.company;
    const sub = req.user && req.user.sub;
    if (!company || !company.id || !sub) return next();
    const f = typeof feature === 'function' ? feature(req) : feature;
    if (!FEATURES[f]) return next();
    const ctx = {
      companyId: company.id, sub, feature: f, startedAt: Date.now(), firstAt: null, sawText: false,
      status: 'ok', errorCode: null, errorText: null, calls: new Map(), sources: [], app: parseApp(req), done: false,
    };
    const write = res.write;
    res.write = function (chunk, ...rest) {
      try { _sniffSse(ctx, chunk); } catch { /* reading never breaks the answer */ }
      return write.call(this, chunk, ...rest);
    };
    const json = res.json;
    res.json = function (body) {
      try { _sniffJson(ctx, res.statusCode, body); } catch { /* as above */ }
      return json.call(this, body);
    };
    const end = (how) => {
      if (ctx.done) return;
      ctx.done = true;
      if (res.statusCode >= 400 && ctx.status !== 'error') {
        ctx.status = 'error';
        ctx.errorCode = ctx.errorCode || `http_${res.statusCode}`;
      }
      if (how === 'close' && !res.writableFinished && ctx.status === 'ok') ctx.status = 'stopped';
      ctx.endedAt = Date.now();
      write_(ctx, db).catch((e) => logger.warn('activity', `request not recorded for company ${ctx.companyId}: ${e.message}`));
    };
    res.on('finish', () => end('finish'));
    res.on('close', () => end('close'));
    _als.run(ctx, next);
  };
}

/** The request being recorded, if any (for tests and the few callers that add to it). */
function current() {
  const ctx = _als.getStore();
  return ctx && !ctx.done ? ctx : null;
}

/**
 * One AI call made for the request (usageMeter.meterLLM). `paidBy` 'company'
 * calls count toward the company's spend; the key is the one its model ran on
 * (companyModels.pickProvider over the company's keys).
 */
function addUsage({ model, inputTokens = 0, outputTokens = 0, userCostUsd = 0, paidBy = 'quickmind' } = {}) {
  const ctx = current();
  if (!ctx || !model) return;
  const c = ctx.calls.get(model) || { in: 0, out: 0, companyUsd: 0, paidBy: 'quickmind', provider: null, n: 0 };
  c.in += Number(inputTokens) || 0;
  c.out += Number(outputTokens) || 0;
  c.n += 1;
  if (paidBy === 'company') {
    c.companyUsd += Number(userCostUsd) || 0;
    c.paidBy = 'company';
    try {
      const auth = require('./llmAuth').currentLlmAuth();
      c.provider = auth && auth._keys && auth._keys.size
        ? require('./companyModels').pickProvider(model, new Set(auth._keys.keys()))
        : (auth && auth.provider) || null;
    } catch { /* the key it ran on is a detail */ }
  }
  ctx.calls.set(model, c);
}

/** One of the organization's data sources asked for the request (companyMcp). */
function addSource({ name, tool, ms, ok, error } = {}) {
  const ctx = current();
  if (!ctx || ctx.sources.length >= 20) return;
  const s = { name: short(name, 60), tool: short(tool, 60), ms: Math.max(0, Math.round(Number(ms) || 0)), ok: !!ok };
  if (!ok) s.error = short(error, 140);
  ctx.sources.push(s);
  if (!ok && ctx.status === 'ok') {
    ctx.status = 'warn';
    ctx.errorCode = ctx.errorCode || 'data_source';
    ctx.errorText = ctx.errorText || short(`${s.name} could not answer: ${s.error}`);
  }
}

/** The row a finished request leaves (pure: tested directly). */
function rowOf(ctx) {
  let model = null; let best = -1; let input = 0; let output = 0; let companyUsd = 0; let provider = null; let paidBy = 'quickmind';
  for (const [m, c] of ctx.calls) {
    input += c.in; output += c.out; companyUsd += c.companyUsd;
    if (c.paidBy === 'company') paidBy = 'company';
    // The answer's model: the call that wrote the most.
    if (c.out > best) { best = c.out; model = m; provider = c.provider; }
  }
  const ended = ctx.endedAt || Date.now();
  return {
    companyId: ctx.companyId, sub: ctx.sub, feature: ctx.feature, model, provider: paidBy === 'company' ? provider : null, paidBy,
    inputTokens: Math.min(input, 2147483647), outputTokens: Math.min(output, 2147483647),
    companyUsd: Math.round(companyUsd * 1e6) / 1e6,
    durationMs: Math.max(0, ended - ctx.startedAt), firstMs: ctx.firstAt ? Math.max(0, ctx.firstAt - ctx.startedAt) : null,
    status: STATUSES.includes(ctx.status) ? ctx.status : 'ok', errorCode: ctx.errorCode || null, errorText: ctx.errorText || null,
    appVersion: ctx.app && ctx.app.version, appPlatform: ctx.app && ctx.app.platform, sources: ctx.sources,
  };
}

async function write_(ctx, db = pool) {
  const r = rowOf(ctx);
  await db.query(
    `INSERT INTO company_requests
       (company_id, user_id, feature, model, key_provider, paid_by, input_tokens, output_tokens, company_cost_usd,
        duration_ms, first_ms, status, error_code, error_text, app_version, app_platform, sources)
     VALUES ($1, (SELECT id FROM users WHERE supabase_id = $2), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb)`,
    [r.companyId, r.sub, r.feature, r.model, r.provider, r.paidBy, r.inputTokens, r.outputTokens, r.companyUsd,
      r.durationMs, r.firstMs, r.status, r.errorCode, r.errorText, r.appVersion, r.appPlatform, JSON.stringify(r.sources)]
  );
}

const _seen = new Map();   // `${companyId}|${sub}` → { at, sig }

/** A member's app and last moment seen (companyGate, every request; at most every 5 minutes each). */
function seen(req, { db = pool, now = Date.now() } = {}) {
  const c = req && req.company;
  const sub = req && req.user && req.user.sub;
  if (!c || !c.id || !sub) return;
  const app = parseApp(req);
  const sig = `${app.version}|${app.platform}|${app.update}|${app.updateVersion}`;
  const k = `${c.id}|${sub}`;
  const prev = _seen.get(k);
  if (prev && now - prev.at < SEEN_EVERY_MS && prev.sig === sig) return;
  _seen.set(k, { at: now, sig });
  if (_seen.size > 20000) _seen.delete(_seen.keys().next().value);
  // Returned so a caller (a test) can wait for it; requests never do.
  return db.query(
    `UPDATE company_members SET last_seen_at = NOW(),
            app_version = COALESCE($3, app_version), app_platform = COALESCE($4, app_platform),
            app_update = COALESCE($5, app_update),
            app_update_version = CASE WHEN $5::text IS NULL THEN app_update_version ELSE $6 END
      WHERE company_id = $1 AND user_id = (SELECT id FROM users WHERE supabase_id = $2)`,
    [c.id, sub, app.version, app.platform, app.update, app.updateVersion]
  ).catch((e) => logger.warn('activity', `last seen not recorded: ${e.message}`));
}

/** The daily sweep: rows older than KEEP_DAYS go (jobs.js). */
async function prune({ db = pool } = {}) {
  const { rowCount } = await db.query(`DELETE FROM company_requests WHERE created_at < NOW() - make_interval(days => $1)`, [KEEP_DAYS]);
  return rowCount || 0;
}

/* ── Reading ──────────────────────────────────────────────────────────────── */

const TZ_RE = /^[A-Za-z]+(?:[/_+-][A-Za-z0-9_+-]+)*$/;
function cleanTz(tz) { const s = String(tz || '').trim(); return s && s.length <= 64 && TZ_RE.test(s) ? s : 'UTC'; }
function cleanRange(r) { return RANGES.includes(r) ? r : 'month'; }

function httpError(status, code, message) { return Object.assign(new Error(message), { status, code }); }
function _id(companyId) {
  const id = String(companyId == null ? '' : companyId).trim();
  if (!UUID_RE.test(id)) throw httpError(404, 'not_found', 'No such organization.');
  return id.toLowerCase();
}

const FROM_SQL = {
  today: `date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1`,
  '7d': `(date_trunc('day', now() AT TIME ZONE $1) - interval '6 days') AT TIME ZONE $1`,
  month: `date_trunc('month', now() AT TIME ZONE $1) AT TIME ZONE $1`,
  '90d': `(date_trunc('day', now() AT TIME ZONE $1) - interval '89 days') AT TIME ZONE $1`,
};

// What a range is compared with: the same stretch one step back, on the
// admin's clock, so a part day or month meets a part one (yesterday by this
// time, last month so far, the 7 or 90 days before), never a window that
// slides across a different number of working days.
const PREV_SQL = {
  today: [`(date_trunc('day', now() AT TIME ZONE $1) - interval '1 day') AT TIME ZONE $1`, `((now() AT TIME ZONE $1) - interval '1 day') AT TIME ZONE $1`],
  '7d': [`(date_trunc('day', now() AT TIME ZONE $1) - interval '13 days') AT TIME ZONE $1`, `((now() AT TIME ZONE $1) - interval '7 days') AT TIME ZONE $1`],
  month: [`(date_trunc('month', now() AT TIME ZONE $1) - interval '1 month') AT TIME ZONE $1`, `((now() AT TIME ZONE $1) - interval '1 month') AT TIME ZONE $1`],
  '90d': [`(date_trunc('day', now() AT TIME ZONE $1) - interval '179 days') AT TIME ZONE $1`, `((now() AT TIME ZONE $1) - interval '90 days') AT TIME ZONE $1`],
};

/** Where a range starts and ends, and the stretch it is compared with, in the admin's time zone (a zone Postgres does not know is UTC). */
async function bounds(range, tz, db = pool) {
  const r = cleanRange(range);
  const z = cleanTz(tz);
  try {
    // Each bound twice: as a timestamptz (pg hands back a JS Date, for what is
    // shown) and as text, for the SQL. A JS Date keeps milliseconds only, and
    // Postgres keeps microseconds: the end of the window (now(), e.g. .123900)
    // went back to the query as .123000, so a request recorded in that same
    // millisecond (.123400) fell outside it and was not counted — the 'By person'
    // test's intermittent 0 instead of 1 on a fast CI runner. The text keeps
    // the exact instant. now() is the same for every column of one statement.
    const { rows } = await db.query(
      `SELECT ${FROM_SQL[r]} AS from_ts, now() AS to_ts, ${PREV_SQL[r][0]} AS prev_from, ${PREV_SQL[r][1]} AS prev_to,
              (${FROM_SQL[r]})::text AS from_x, now()::text AS to_x, (${PREV_SQL[r][0]})::text AS prev_from_x, (${PREV_SQL[r][1]})::text AS prev_to_x`, [z]);
    const x = rows[0];
    return {
      range: r, tz: z,
      from: new Date(x.from_ts), to: new Date(x.to_ts), prevFrom: new Date(x.prev_from), prevTo: new Date(x.prev_to),
      sql: { from: x.from_x, to: x.to_x, prevFrom: x.prev_from_x, prevTo: x.prev_to_x },
    };
  } catch (e) {
    if (z !== 'UTC' && /time zone/i.test(String(e && e.message))) return bounds(r, 'UTC', db);
    throw e;
  }
}

const num = (v) => (v == null ? 0 : Number(v) || 0);
const money = (v) => Math.round(num(v) * 100) / 100;

function labelOf(model) {
  if (!model) return null;
  try { return require('./companyModels').labelFor(model); } catch { return model; }
}

/** -1, 0, 1 for two "1.0.15"-style versions. */
function cmpVersion(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** How a person's app stands: up to date, behind, an update waiting, an update that keeps failing. */
function appStatus({ version, update } = {}, latest = null) {
  if (!version) return 'unknown';
  if (update === 'failed') return 'cant_update';
  if (update === 'downloaded') return 'update_ready';
  if (latest && cmpVersion(version, latest) < 0) return 'behind';
  return latest ? 'up_to_date' : 'unknown';
}

/** The whole Overview tab in one answer. */
async function overview(companyId, { range, tz, db = pool, latestVersion = null } = {}) {
  const id = _id(companyId);
  const b = await bounds(range, tz, db);
  const W = 'company_id = $1 AND created_at >= $2 AND created_at < $3';
  const args = [id, b.sql.from, b.sql.to];
  const [tot, prev, perDay, perHour, byFeature, byModel, top, seats, failingSources, cantUpdate] = await Promise.all([
    db.query(
      `SELECT COUNT(*)::int AS requests, COUNT(DISTINCT user_id)::int AS people,
              COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens, COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(company_cost_usd), 0) AS company_usd,
              COUNT(*) FILTER (WHERE status = 'error')::int AS errors,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE model IS NOT NULL AND status IN ('ok', 'warn')) AS median_ms,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE model IS NOT NULL AND status IN ('ok', 'warn')) AS p95_ms
         FROM company_requests WHERE ${W}`, args),
    db.query(`SELECT COUNT(*)::int AS requests FROM company_requests WHERE company_id = $1 AND created_at >= $2 AND created_at < $3`, [id, b.sql.prevFrom, b.sql.prevTo]),
    db.query(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, COALESCE(r.requests, 0)::int AS requests, COALESCE(r.errors, 0)::int AS errors
         FROM generate_series(date_trunc('day', $2::timestamptz AT TIME ZONE $4), date_trunc('day', $3::timestamptz AT TIME ZONE $4), interval '1 day') AS d(day)
         LEFT JOIN (SELECT date_trunc('day', created_at AT TIME ZONE $4) AS day, COUNT(*) AS requests, COUNT(*) FILTER (WHERE status = 'error') AS errors
                      FROM company_requests WHERE ${W} GROUP BY 1) r ON r.day = d.day
        ORDER BY d.day`, [...args, b.tz]),
    // Today is one day: its chart is by the hour, up to this one.
    b.range !== 'today' ? { rows: [] } : db.query(
      `SELECT to_char(h.hour, 'HH24')::int AS hour, COALESCE(r.requests, 0)::int AS requests, COALESCE(r.errors, 0)::int AS errors
         FROM generate_series(date_trunc('hour', $2::timestamptz AT TIME ZONE $4), date_trunc('hour', $3::timestamptz AT TIME ZONE $4), interval '1 hour') AS h(hour)
         LEFT JOIN (SELECT date_trunc('hour', created_at AT TIME ZONE $4) AS hour, COUNT(*) AS requests, COUNT(*) FILTER (WHERE status = 'error') AS errors
                      FROM company_requests WHERE ${W} GROUP BY 1) r ON r.hour = h.hour
        ORDER BY h.hour`, [...args, b.tz]),
    db.query(`SELECT feature, COUNT(*)::int AS requests FROM company_requests WHERE ${W} GROUP BY feature ORDER BY 2 DESC`, args),
    db.query(
      `SELECT model, COUNT(*)::int AS requests, COALESCE(SUM(company_cost_usd), 0) AS company_usd
         FROM company_requests WHERE ${W} AND model IS NOT NULL GROUP BY model ORDER BY 3 DESC, 2 DESC LIMIT 8`, args),
    db.query(
      `SELECT r.user_id, u.name, u.email, COUNT(*)::int AS requests, COALESCE(SUM(r.company_cost_usd), 0) AS company_usd
         FROM company_requests r LEFT JOIN users u ON u.id = r.user_id
        WHERE r.company_id = $1 AND r.created_at >= $2 AND r.created_at < $3 AND r.user_id IS NOT NULL
        GROUP BY r.user_id, u.name, u.email ORDER BY requests DESC, company_usd DESC LIMIT 5`, args),
    db.query(`SELECT c.seats, (SELECT COUNT(*) FROM company_members m WHERE m.company_id = c.id)::int AS members FROM companies c WHERE c.id = $1`, [id]),
    db.query(
      `SELECT s->>'name' AS name, COUNT(*)::int AS failures, MAX(r.created_at) AS last_at,
              (array_agg(s->>'error' ORDER BY r.created_at DESC))[1] AS error
         FROM company_requests r CROSS JOIN LATERAL jsonb_array_elements(r.sources) AS s
        WHERE r.company_id = $1 AND r.created_at >= date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2
          AND COALESCE((s->>'ok')::boolean, true) = false
        GROUP BY 1 ORDER BY 2 DESC LIMIT 3`, [id, b.tz]),
    db.query(`SELECT COUNT(*)::int AS n FROM company_members WHERE company_id = $1 AND app_update = 'failed'`, [id]),
  ]);
  const t = tot.rows[0] || {};
  const requests = num(t.requests);
  const out = {
    range: b.range, tz: b.tz, from: b.from.toISOString(), to: b.to.toISOString(),
    people: { active: num(t.people), seats: num(seats.rows[0] && seats.rows[0].seats), members: num(seats.rows[0] && seats.rows[0].members) },
    requests: { count: requests, previous: num(prev.rows[0] && prev.rows[0].requests) },
    tokens: { input: num(t.input_tokens), output: num(t.output_tokens) },
    spend: { companyUsd: money(t.company_usd) },
    errors: { count: num(t.errors) },
    latency: { medianMs: t.median_ms == null ? null : Math.round(num(t.median_ms)), p95Ms: t.p95_ms == null ? null : Math.round(num(t.p95_ms)) },
    perDay: perDay.rows.map((r) => ({ day: r.day, requests: num(r.requests), errors: num(r.errors) })),
    perHour: perHour.rows.map((r) => ({ hour: num(r.hour), requests: num(r.requests), errors: num(r.errors) })),
    byFeature: byFeature.rows.map((r) => ({ feature: r.feature, label: FEATURES[r.feature] || r.feature, requests: num(r.requests) })),
    byModel: byModel.rows.map((r) => ({ model: r.model, label: labelOf(r.model), requests: num(r.requests), companyUsd: money(r.company_usd) })),
    topPeople: top.rows.map((r) => ({ userId: r.user_id, name: r.name || null, email: r.email || null, requests: num(r.requests), companyUsd: money(r.company_usd) })),
    attention: [],
  };
  for (const s of failingSources.rows) {
    out.attention.push({
      kind: 'source', tone: 'bad', page: 'sources',
      title: `The ${s.name} data source failed ${num(s.failures)} time${num(s.failures) === 1 ? '' : 's'} today`,
      // The app says when, on the admin's clock, from `at`.
      detail: `${s.error ? `${short(s.error, 120).replace(/\.$/, '')}. ` : ''}Check it under Data sources.`,
      at: new Date(s.last_at).toISOString(),
    });
  }
  const stuck = num(cantUpdate.rows[0] && cantUpdate.rows[0].n);
  if (stuck) {
    out.attention.push({
      kind: 'update', tone: 'warn', page: 'people',
      title: `${stuck} ${stuck === 1 ? "person's app can't" : "people's apps can't"} update`,
      detail: `Their update keeps failing to install. Send them the installer link: one install by hand fixes it.${latestVersion ? ` The newest is ${latestVersion}.` : ''}`,
    });
  }
  try {
    for (const k of await require('./companyAiKey').getKeys(id)) {
      if (k.status === 'invalid' || k.status === 'no_credit') {
        out.attention.push({
          kind: 'key', tone: 'bad', page: 'keys',
          title: k.status === 'invalid' ? `The ${k.label} key was rejected` : `The ${k.label} account is out of credit`,
          detail: 'Requests that run on it stop until it is fixed in AI models & keys.',
        });
      }
    }
  } catch (e) { logger.warn('activity', `keys for attention: ${e.message}`); }
  try {
    const bud = await require('./companyBudget').get(id, { db });
    out.spend.budgetUsd = bud.limitUsd;
    if (bud.limitUsd && bud.spentUsd != null) {
      const now = new Date();
      const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
      const monthEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
      const elapsed = Math.max(1, now.getTime() - monthStart) / (monthEnd - monthStart);
      const pct = Math.round((bud.spentUsd / bud.limitUsd) * 100);
      const pace = Math.round((bud.spentUsd / elapsed / bud.limitUsd) * 100);
      out.spend.budgetPct = pct;
      out.spend.monthUsd = money(bud.spentUsd);
      out.attention.push({
        kind: 'budget', tone: bud.reached ? 'bad' : (bud.warned || pace >= 100) ? 'warn' : 'info', page: 'keys',
        title: bud.reached ? `The monthly budget is reached: ${pct}% used` : `Budget: ${pct}% used`,
        detail: bud.reached ? 'Admins were emailed; nobody\'s AI has stopped.' : `On pace for about ${pace}% by the end of the month.`,
      });
    }
  } catch (e) { logger.warn('activity', `budget for attention: ${e.message}`); }
  return out;
}

/** The By person tab: every member (and open invitation), with their range's numbers and their app. */
async function people(companyId, { range, tz, db = pool, latestVersion = null } = {}) {
  const id = _id(companyId);
  const b = await bounds(range, tz, db);
  const args = [id, b.sql.from, b.sql.to];
  const [members, mix, invites] = await Promise.all([
    db.query(
      `SELECT m.user_id, u.name, u.email, m.role, m.joined_at, m.last_seen_at, m.app_version, m.app_platform, m.app_update, m.app_update_version,
              COALESCE(a.requests, 0)::int AS requests, COALESCE(a.company_usd, 0) AS company_usd, COALESCE(a.errors, 0)::int AS errors,
              a.median_ms, a.last_at
         FROM company_members m JOIN users u ON u.id = m.user_id
         LEFT JOIN (SELECT user_id, COUNT(*) AS requests, SUM(company_cost_usd) AS company_usd,
                           COUNT(*) FILTER (WHERE status = 'error') AS errors,
                           percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE model IS NOT NULL AND status IN ('ok', 'warn')) AS median_ms,
                           MAX(created_at) AS last_at
                      FROM company_requests WHERE company_id = $1 AND created_at >= $2 AND created_at < $3
                     GROUP BY user_id) a ON a.user_id = m.user_id
        WHERE m.company_id = $1
        ORDER BY requests DESC, lower(COALESCE(u.name, u.email))`, args),
    db.query(`SELECT user_id, feature, COUNT(*)::int AS n FROM company_requests WHERE company_id = $1 AND created_at >= $2 AND created_at < $3 GROUP BY user_id, feature`, args),
    db.query(`SELECT email, role, COALESCE(sent_at, created_at) AS sent_at FROM company_invites WHERE company_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL ORDER BY 3 DESC`, [id]),
  ]);
  const byUser = new Map();
  for (const r of mix.rows) {
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, {});
    byUser.get(r.user_id)[r.feature] = num(r.n);
  }
  return {
    range: b.range, tz: b.tz, latestVersion,
    people: members.rows.map((r) => {
      const app = { version: r.app_version || null, platform: r.app_platform || null, update: r.app_update || null, updateVersion: r.app_update_version || null };
      const lastSeen = [r.last_seen_at, r.last_at].filter(Boolean).map((d) => new Date(d).getTime()).sort((x, y) => y - x)[0];
      return {
        userId: r.user_id, name: r.name || null, email: r.email || null, role: r.role === 'admin' ? 'admin' : 'member',
        joinedAt: r.joined_at ? new Date(r.joined_at).toISOString() : null,
        lastSeenAt: lastSeen ? new Date(lastSeen).toISOString() : null,
        requests: num(r.requests), companyUsd: money(r.company_usd), errors: num(r.errors),
        medianMs: r.median_ms == null ? null : Math.round(num(r.median_ms)),
        byFeature: byUser.get(r.user_id) || {},
        app: { ...app, status: appStatus(app, latestVersion) },
      };
    }),
    invites: invites.rows.map((r) => ({ email: r.email, role: r.role === 'admin' ? 'admin' : 'member', sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : null })),
  };
}

function _like(q) { return `%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`; }

/** The Request log tab, newest first, 50 at a time. `before` is the last row's cursor. */
async function requests(companyId, { range, tz, status, feature, model, userId, q, before, limit = PAGE, db = pool } = {}) {
  const id = _id(companyId);
  const b = await bounds(range, tz, db);
  const where = ['r.company_id = $1', 'r.created_at >= $2', 'r.created_at < $3'];
  const args = [id, b.sql.from, b.sql.to];
  const add = (sql, v) => { args.push(v); where.push(sql.replace('?', `$${args.length}`)); };
  if (status === 'error') where.push(`r.status = 'error'`);
  else if (status === 'problems') where.push(`r.status IN ('warn', 'error')`);
  if (feature && FEATURES[feature]) add('r.feature = ?', feature);
  if (model && typeof model === 'string' && model.length <= 120) add('r.model = ?', model);
  if (userId && UUID_RE.test(String(userId))) add('r.user_id = ?', String(userId).toLowerCase());
  if (q && String(q).trim()) {
    const text = String(q).trim().slice(0, 80);
    args.push(_like(text));
    const like = `$${args.length}`;
    // A request's id (from the detail panel or a CSV), or its first characters.
    if (/^[0-9a-f-]{6,36}$/i.test(text)) {
      args.push(`${text.toLowerCase()}%`);
      where.push(`(u.name ILIKE ${like} OR u.email ILIKE ${like} OR r.id::text LIKE $${args.length})`);
    } else {
      where.push(`(u.name ILIKE ${like} OR u.email ILIKE ${like})`);
    }
  }
  // The cursor keeps the row's time to the microsecond (cursor_ts below): rows
  // in the same millisecond are never skipped between pages.
  const cur = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\|([0-9a-f-]{36})$/i.exec(String(before || ''));
  if (cur) { args.push(cur[1], cur[2].toLowerCase()); where.push(`(r.created_at, r.id) < ($${args.length - 1}::timestamptz, $${args.length}::uuid)`); }
  const n = Math.max(1, Math.min(Number(limit) || PAGE, CSV_MAX_ROWS));
  args.push(n + 1);
  const { rows } = await db.query(
    `SELECT r.id, r.created_at, to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts,
            r.user_id, u.name, u.email, r.feature, r.model, r.key_provider, r.paid_by, r.input_tokens, r.output_tokens,
            r.company_cost_usd, r.duration_ms, r.first_ms, r.status, r.error_code, r.error_text, r.app_version, r.app_platform, r.sources
       FROM company_requests r LEFT JOIN users u ON u.id = r.user_id
      WHERE ${where.join(' AND ')}
      ORDER BY r.created_at DESC, r.id DESC LIMIT $${args.length}`, args);
  const more = rows.length > n;
  const page = rows.slice(0, n);
  const last = page[page.length - 1];
  return { range: b.range, tz: b.tz, requests: page.map(publicRequest), next: more && last ? `${last.cursor_ts}|${last.id}` : null };
}

function publicRequest(r) {
  return {
    id: r.id, at: new Date(r.created_at).toISOString(), userId: r.user_id || null, name: r.name || null, email: r.email || null,
    feature: r.feature, featureLabel: FEATURES[r.feature] || r.feature, model: r.model || null, modelLabel: labelOf(r.model),
    provider: r.key_provider || null, paidBy: r.paid_by, inputTokens: num(r.input_tokens), outputTokens: num(r.output_tokens),
    companyUsd: Math.round(num(r.company_cost_usd) * 1e6) / 1e6, durationMs: r.duration_ms == null ? null : num(r.duration_ms),
    firstMs: r.first_ms == null ? null : num(r.first_ms), status: r.status, errorCode: r.error_code || null, errorText: r.error_text || null,
    appVersion: r.app_version || null, platform: r.app_platform || null, sources: Array.isArray(r.sources) ? r.sources : [],
  };
}

/* ── CSV ──────────────────────────────────────────────────────────────────── */

// A cell a spreadsheet would read as a formula (=, +, -, @, tab, return) is
// written as text.
function csvCell(v) {
  if (v == null) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function csv(rows) { return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n'; }

const PROVIDER_LABEL = { anthropic: 'Anthropic', openai: 'OpenAI', openrouter: 'OpenRouter' };
const PLATFORM_LABEL = { mac: 'Mac', windows: 'Windows', linux: 'Linux' };
const RESULT_LABEL = { ok: 'OK', warn: 'Warning', error: 'Error', stopped: 'Stopped' };

/** The request log as CSV, every row of the range that matches (details only). */
async function requestsCsv(companyId, opts = {}) {
  const { requests: list } = await requests(companyId, { ...opts, before: null, limit: CSV_MAX_ROWS });
  const head = ['Time (UTC)', 'Person', 'Email', 'Feature', 'Model', 'Key', 'Tokens in', 'Tokens out', 'Spend on your keys (USD)', 'Took (ms)', 'First words (ms)', 'Result', 'Error', 'App version', 'Platform', 'Data sources', 'Request id'];
  return csv([head, ...list.map((r) => [
    r.at, r.name, r.email, r.featureLabel, r.modelLabel || 'No model call', r.paidBy === 'company' ? (PROVIDER_LABEL[r.provider] || 'Your key') : 'Included',
    r.inputTokens, r.outputTokens, r.companyUsd.toFixed(6), r.durationMs, r.firstMs, RESULT_LABEL[r.status] || r.status,
    r.errorCode ? `${r.errorCode}${r.errorText ? `: ${r.errorText}` : ''}` : '', r.appVersion, PLATFORM_LABEL[r.platform] || r.platform,
    r.sources.map((s) => `${s.name} › ${s.tool} (${s.ms} ms, ${s.ok ? 'OK' : 'failed'})`).join('; '), r.id,
  ])]);
}

const APP_STATUS_LABEL = { up_to_date: 'Up to date', behind: 'Behind', update_ready: 'Update ready', cant_update: "Can't update", unknown: '' };

/** The people view as CSV. */
async function peopleCsv(companyId, opts = {}) {
  const p = await people(companyId, opts);
  const head = ['Person', 'Email', 'Role', 'Joined', 'Last active', 'Requests', 'Spend on your keys (USD)', 'Errors', 'Median response (ms)', 'App version', 'Platform', 'App status'];
  return csv([head, ...p.people.map((r) => [
    r.name, r.email, r.role === 'admin' ? 'Admin' : 'Member', r.joinedAt, r.lastSeenAt, r.requests, r.companyUsd.toFixed(2), r.errors, r.medianMs,
    r.app.version, PLATFORM_LABEL[r.app.platform] || r.app.platform, APP_STATUS_LABEL[r.app.status] || '',
  ]), ...p.invites.map((i) => [null, i.email, i.role === 'admin' ? 'Admin' : 'Member', null, null, 0, '0.00', 0, null, null, null, 'Invited, not signed in yet'])]);
}

module.exports = {
  FEATURES, STATUSES, RANGES, KEEP_DAYS, PAGE,
  track, current, addUsage, addSource, seen, prune, parseApp, rowOf,
  bounds, cleanTz, cleanRange, cmpVersion, appStatus, overview, people, requests, publicRequest, requestsCsv, peopleCsv, csvCell,
};
