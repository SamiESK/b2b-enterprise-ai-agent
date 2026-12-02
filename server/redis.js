'use strict';


const logger = require('./logger');

let client = null;

const _REDIS_URL = process.env.REDIS_URL || '';
let _everReady = false;
if (_REDIS_URL && !/^rediss?:\/\//.test(_REDIS_URL)) {
  logger.warn('redis', 'REDIS_URL is not a redis:// URL — ignoring it (in-memory fallback).');
}

if (/^rediss?:\/\//.test(_REDIS_URL)) {
  const Redis = require('ioredis');
  const MAX_ATTEMPTS = parseInt(process.env.REDIS_MAX_RECONNECT || '', 10) || 5;
  let _down = false;

  client = new Redis(process.env.REDIS_URL, {
    enableOfflineQueue: true,
    maxRetriesPerRequest: 3,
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

  client.on('error', (err) => {
    if (_down) return;
    logger.warn('redis', `Redis error: ${(err && (err.message || err.code)) || 'connection failed'}`);
  });
  client.on('ready', () => {
    if (_down) logger.info('redis', 'Redis reconnected.');
    if (!_everReady) {
      _everReady = true;
      logger.info('redis', 'Connected - shared cache, OTP store and rate-limit counters are cross-task.');
    }
    _down = false;
  });

  process.on('unhandledRejection', (reason) => {
    const msg = String((reason && (reason.message || reason.code)) || '');
    const isRedis = (reason && reason.name === 'MaxRetriesPerRequestError')
      || /max retries per request|Connection is closed|Stream isn't writeable|ECONNREFUSED|ENOTFOUND|ETIMEDOUT/i.test(msg);
    if (isRedis) return;
    throw reason;
  });
}

function redisStatus() {
  if (!client) return 'in-memory';
  if (client.status === 'ready') return 'shared';
  return _everReady ? 'degraded' : 'connecting';
}

module.exports = { client, redisStatus };
