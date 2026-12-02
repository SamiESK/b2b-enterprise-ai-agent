'use strict';


const { AsyncResource } = require('async_hooks');
const logger = require('./logger');
const { TIMEOUTS } = require('./config');

const CONCURRENCY = TIMEOUTS.bgLlmConcurrency;
const MAX_WAIT_MS = TIMEOUTS.bgLlmMaxWaitMs;

let _inflight = 0;
let _shedTotal = 0;
const _lanes = { high: [], normal: [] };

function _depth() { return _lanes.high.length + _lanes.normal.length; }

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
    if (item.shed) continue;
    clearTimeout(item.timer);
    _inflight++;
    item.start();
  }
}

function runQueued(fn, { priority = 'normal', label = 'llm' } = {}) {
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
    if (item.timer.unref) item.timer.unref();
    (priority === 'high' ? _lanes.high : _lanes.normal).push(item);
    _maybeLogDepth();
    _next();
  });
}

function stats() {
  return { inflight: _inflight, depth: _depth(), high: _lanes.high.length, normal: _lanes.normal.length, shedTotal: _shedTotal, concurrency: CONCURRENCY };
}

module.exports = { runQueued, stats };
