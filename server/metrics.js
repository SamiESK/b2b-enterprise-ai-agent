'use strict';


const logger = require('./logger');

const _win = { req: 0, s429: 0, s5xx: 0, s401: 0, legacyAuth: 0 };
const _total = { req: 0, s429: 0, s5xx: 0, s401: 0, legacyAuth: 0, startedAt: Date.now() };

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

function legacyAuthAccepted() {
  _win.legacyAuth++; _total.legacyAuth++;
}

function startMetricsSummary() {
  const t = setInterval(() => {
    if (_win.req === 0) return;
    let q = '';
    try {
      const s = require('./llmQueue').stats();
      q = ` llmq={inflight:${s.inflight},depth:${s.depth},shed:${s.shedTotal}}`;
    } catch { }
    const legacy = _win.legacyAuth ? ` legacyAuth=${_win.legacyAuth}` : '';
    logger.info('ops', `req=${_win.req} 429=${_win.s429} 5xx=${_win.s5xx} auth401=${_win.s401}${legacy}${q}`);
    _win.req = 0; _win.s429 = 0; _win.s5xx = 0; _win.s401 = 0; _win.legacyAuth = 0;
  }, 60_000);
  t.unref();
}

function metricsSnapshot() {
  let llmQueue = null;
  try { llmQueue = require('./llmQueue').stats(); } catch { }
  return {
    uptimeS: Math.round((Date.now() - _total.startedAt) / 1000),
    totals: { requests: _total.req, http429: _total.s429, http5xx: _total.s5xx, http401: _total.s401, legacyAuth: _total.legacyAuth },
    llmQueue,
  };
}

module.exports = { metricsMiddleware, startMetricsSummary, metricsSnapshot, legacyAuthAccepted };
