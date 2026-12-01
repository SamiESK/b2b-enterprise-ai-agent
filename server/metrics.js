'use strict';

/**
 * metrics.js — lightweight in-process ops counters.
 *
 * Not a metrics *system* — a heartbeat. Every 60s (only when there was
 * traffic) one log line summarizes the window:
 *
 *   [ops] req=142 429=0 5xx=1 auth401=3 llmq={inflight:2,depth:0,shed:0}
 *
 * That single line answers "was the server healthy at 14:02?" from CloudWatch
 * logs without any external tooling, and makes saturation (429s climbing,
 * llm-queue depth growing) visible as a trend instead of an anecdote.
 * Counters also ride on /health for point-in-time checks.
 */

const logger = require('./logger');

const _win = { req: 0, s429: 0, s5xx: 0, s401: 0, legacyAuth: 0 };
const _total = { req: 0, s429: 0, s5xx: 0, s401: 0, legacyAuth: 0, startedAt: Date.now() };

/** Express middleware — counts every response by status class. */
function metricsMiddleware(req, res, next) {
  res.on('finish', () => {
    _win.req++; _total.req++;
    const s = res.statusCode;
    if (s === 429)      { _win.s429++; _total.s429++; }
    else if (s === 401) { _win.s401++; _total.s401++; }
    else if (s >= 500)  { _win.s5xx++; _total.s5xx++; }
  });
  next();
}

/**
 * A request authenticated by the RETIRING issuer (authIssuers.js). Counting
 * these is what turns "is anyone still on the old auth server?" into an
 * observation: the migration is finished when this stays at zero, and
 * LEGACY_AUTH_URL can be removed. Without it that call is a guess.
 */
function legacyAuthAccepted() {
  _win.legacyAuth++; _total.legacyAuth++;
}

/** Start the 60s summary logger. Silent when there was no traffic. */
function startMetricsSummary() {
  const t = setInterval(() => {
    if (_win.req === 0) return;
    let q = '';
    try {
      const s = require('./llmQueue').stats();
      q = ` llmq={inflight:${s.inflight},depth:${s.depth},shed:${s.shedTotal}}`;
    } catch { /* queue module unavailable — skip */ }
    const legacy = _win.legacyAuth ? ` legacyAuth=${_win.legacyAuth}` : '';
    logger.info('ops', `req=${_win.req} 429=${_win.s429} 5xx=${_win.s5xx} auth401=${_win.s401}${legacy}${q}`);
    _win.req = 0; _win.s429 = 0; _win.s5xx = 0; _win.s401 = 0; _win.legacyAuth = 0;
  }, 60_000);
  t.unref();
}

/** Point-in-time snapshot for /health. */
function metricsSnapshot() {
  let llmQueue = null;
  try { llmQueue = require('./llmQueue').stats(); } catch { /* unavailable */ }
  return {
    uptimeS: Math.round((Date.now() - _total.startedAt) / 1000),
    totals: { requests: _total.req, http429: _total.s429, http5xx: _total.s5xx, http401: _total.s401, legacyAuth: _total.legacyAuth },
    llmQueue,
  };
}

module.exports = { metricsMiddleware, startMetricsSummary, metricsSnapshot, legacyAuthAccepted };
