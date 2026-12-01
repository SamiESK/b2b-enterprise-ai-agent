'use strict';

/**
 * llmQueue.js — bounded-concurrency gate for BACKGROUND LLM completions.
 *
 * Every user question fires a tail of background calls (title generation,
 * memory extraction, conversation summaries, the desktop's conversation
 * matcher via /api/ai/chat). Unthrottled, a burst of users multiplies into
 * hundreds of simultaneous OpenRouter requests on one account — 429 storms,
 * whose retries add MORE requests, which last week bled into user-visible
 * failures. This queue lets background work trickle through a fixed number
 * of slots instead of competing with itself in the same instant.
 *
 * What this deliberately is NOT:
 *  - Not a job system: in-memory, no persistence. Background calls are
 *    best-effort enrichments; losing one on restart costs a log line.
 *  - Not in the user-facing path: answer streams call openrouterClient
 *    directly and never pass through here — structurally, not by policy.
 *  - Not cross-instance: the cap is per server process (N replicas → N×cap),
 *    which keeps Redis out of the correctness path.
 *
 * Two lanes: 'high' (a client is actively waiting — /api/ai/chat) always
 * dequeues before 'normal' (fire-and-forget extraction/titles/summaries).
 *
 * Backpressure: a queued call that can't start within maxWaitMs is SHED —
 * rejected with a clear error the callers already survive — so a burst
 * drains and stops instead of hammering OpenRouter with stale enrichment
 * work minutes after the burst ended.
 */

const { AsyncResource } = require('async_hooks');
const logger = require('./logger');
const { TIMEOUTS } = require('./config');

const CONCURRENCY = TIMEOUTS.bgLlmConcurrency;
const MAX_WAIT_MS = TIMEOUTS.bgLlmMaxWaitMs;

let _inflight = 0;
let _shedTotal = 0;
const _lanes = { high: [], normal: [] };

function _depth() { return _lanes.high.length + _lanes.normal.length; }

// Log queue pressure without spamming: only when depth crosses a multiple of
// 10, at most once per 5s. Silence means healthy.
let _lastDepthLog = 0;
function _maybeLogDepth() {
  const d = _depth();
  if (d >= 10 && d % 10 === 0 && Date.now() - _lastDepthLog > 5_000) {
    _lastDepthLog = Date.now();
    logger.info('llm-queue', `depth=${d} inflight=${_inflight} shedTotal=${_shedTotal}`);
  }
}

function _next() {
  while (_inflight < CONCURRENCY) {
    const item = _lanes.high.shift() || _lanes.normal.shift();
    if (!item) return;
    if (item.shed) continue; // timed out while waiting — already rejected
    clearTimeout(item.timer);
    _inflight++;
    item.start();
  }
}

/**
 * Run `fn` (async) when a background slot is free.
 * @param {() => Promise<*>} fn
 * @param {{priority?: 'interactive'|'high'|'normal', label?: string}} [opts]
 *   interactive — a human is waiting on THIS call (dictation cleanup, command
 *                 correction): bypasses the queue entirely, like answer streams.
 *   high        — a client request is blocked on it (/api/ai/chat): queued,
 *                 but always dequeues before normal.
 *   normal      — fire-and-forget enrichment (memory, titles, summaries).
 * @returns {Promise<*>} fn's result, or rejection when shed after maxWaitMs
 */
function runQueued(fn, { priority = 'normal', label = 'llm' } = {}) {
  // A queued job is STARTED by whichever job frees a slot (_next runs in that
  // job's .finally), so without this it would run in someone else's request
  // context: its cost booked to their transaction (usageMeter) and, worse, a
  // call made on their AI key (llmAuth, ADR 0022). Bound here, it always runs
  // in the context of the request that queued it.
  fn = AsyncResource.bind(fn);
  if (priority === 'interactive') return Promise.resolve().then(fn);
  return new Promise((resolve, reject) => {
    const item = {
      shed: false,
      timer: null,
      start: () => {
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => { _inflight--; _next(); });
      },
    };
    item.timer = setTimeout(() => {
      item.shed = true;
      _shedTotal++;
      logger.warn('llm-queue', `Shed '${label}' after ${MAX_WAIT_MS / 1000}s wait (depth=${_depth()}, inflight=${_inflight}, shedTotal=${_shedTotal})`);
      reject(new Error(`Background LLM call shed after ${MAX_WAIT_MS / 1000}s in queue`));
    }, MAX_WAIT_MS);
    if (item.timer.unref) item.timer.unref(); // never hold the process open
    (priority === 'high' ? _lanes.high : _lanes.normal).push(item);
    _maybeLogDepth();
    _next();
  });
}

/** Snapshot for health endpoints / debugging. */
function stats() {
  return { inflight: _inflight, depth: _depth(), high: _lanes.high.length, normal: _lanes.normal.length, shedTotal: _shedTotal, concurrency: CONCURRENCY };
}

module.exports = { runQueued, stats };
