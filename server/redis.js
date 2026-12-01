'use strict';

/**
 * redis.js — Shared ioredis client.
 *
 * Only connects if REDIS_URL is a real redis:// URL. It isn't anywhere today —
 * local dev has none, and production parks the secret at the 'unused' sentinel
 * because there is no Redis in the AWS stack yet — so the exported `client` is
 * null and callers fall back to in-memory behaviour; the app runs normally
 * without Redis.
 *
 * Point REDIS_URL at a real instance (deployed environments read it from Secrets
 * Manager) to enable distributed rate limiting.
 *
 * Resilience: Redis is OPTIONAL, so an unreachable or misconfigured URL (a host
 * only reachable from inside the VPC used from outside it, a duplicate line in
 * .env, a prod Redis blip) must never spam the logs forever or crash the
 * process. We bound the reconnection, log at most once per down-episode, and
 * guard the process against the connection/retry rejections those commands
 * raise.
 */

const logger = require('./logger');

let client = null;

// Only a real redis:// / rediss:// URL constructs a client. Anything else —
// the 'unused' sentinel some deployments park in the secret, a stray value —
// is treated as "no Redis" (in-memory fallback), not handed to ioredis to
// choke on.
const _REDIS_URL = process.env.REDIS_URL || '';
let _everReady = false;
if (_REDIS_URL && !/^rediss?:\/\//.test(_REDIS_URL)) {
  logger.warn('redis', 'REDIS_URL is not a redis:// URL — ignoring it (in-memory fallback).');
}

if (/^rediss?:\/\//.test(_REDIS_URL)) {
  const Redis = require('ioredis');
  const MAX_ATTEMPTS = parseInt(process.env.REDIS_MAX_RECONNECT || '', 10) || 5;
  let _down = false; // true once we've logged the current outage (dedupes spam)

  client = new Redis(process.env.REDIS_URL, {
    enableOfflineQueue: true, // queue commands while connecting — prevents a startup race
    maxRetriesPerRequest: 3,
    // Bounded reconnection: give up after MAX_ATTEMPTS so an unreachable /
    // misconfigured URL degrades QUIETLY to the in-memory fallback instead of
    // retrying — and log-spamming — forever. Returning null stops reconnecting.
    retryStrategy: (times) => {
      if (times > MAX_ATTEMPTS) {
        if (!_down) {
          logger.warn('redis', `Redis unreachable after ${MAX_ATTEMPTS} attempts — continuing without it (in-memory fallback).`);
          _down = true;
        }
        return null;
      }
      return Math.min(times * 200, 3000);
    },
  });

  // Log connection errors at most once per down-episode so a flapping/absent
  // Redis can't flood the logs.
  client.on('error', (err) => {
    if (_down) return;
    logger.warn('redis', `Redis error: ${(err && (err.message || err.code)) || 'connection failed'}`);
  });
  client.on('ready', () => {
    if (_down) logger.info('redis', 'Redis reconnected.');
    // Announce the first connect. Every other path through this module is
    // deliberately quiet, which means silence proves nothing: a healthy shared
    // cache and a silently degraded in-memory fallback look identical in the
    // logs. One line at startup makes them distinguishable.
    if (!_everReady) {
      _everReady = true;
      logger.info('redis', 'Connected - shared cache, OTP store and rate-limit counters are cross-task.');
    }
    _down = false;
  });

  // Once reconnection is abandoned (or during the initial connect), any command
  // queued from a boot path rejects with MaxRetriesPerRequestError. Those live in
  // many call sites that can't all be guaranteed to .catch(), so protect the
  // process: swallow ONLY ioredis connection/retry rejections (Redis is optional
  // by design) and re-throw everything else so real bugs keep their default
  // crash-loud behaviour. Registered only when REDIS_URL is set — no Redis, no
  // handler, no change to default rejection handling.
  process.on('unhandledRejection', (reason) => {
    const msg = String((reason && (reason.message || reason.code)) || '');
    const isRedis = (reason && reason.name === 'MaxRetriesPerRequestError')
      || /max retries per request|Connection is closed|Stream isn't writeable|ECONNREFUSED|ENOTFOUND|ETIMEDOUT/i.test(msg);
    if (isRedis) return; // already surfaced via the 'error' handler above
    throw reason;        // preserve default handling for non-Redis rejections
  });
}

/**
 * What the process is ACTUALLY doing, for /health. Running more than one task
 * is only correct on the shared path (otp.js, rateLimit.js, the token cache),
 * so this has to be checkable from outside rather than inferred from silence.
 *   'shared'    - connected; safe to run multiple tasks
 *   'connecting'- URL set, not up yet; commands queue
 *   'degraded'  - URL set but unreachable; in-memory fallback, NOT safe at >1 task
 *   'in-memory' - no REDIS_URL; expected in local dev, wrong in production at >1
 */
function redisStatus() {
  if (!client) return 'in-memory';
  if (client.status === 'ready') return 'shared';
  return _everReady ? 'degraded' : 'connecting';
}

module.exports = { client, redisStatus };
