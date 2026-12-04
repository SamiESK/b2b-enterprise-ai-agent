'use strict';

const { sessionAal, hasVerifiedFactor, mfaRequired } = require('../mfa');
const companyGate = require('../companyGate');

const https  = require('https');
const crypto  = require('crypto');
const { targetsForToken } = require('../authIssuers');
const { legacyAuthAccepted } = require('../metrics');
const { authConfig, apiKeyHeader } = require('../authConfig');
const logger = require('../logger');
const Sentry = require('@sentry/node');
const { SERVER } = require('../config');
const { client: redisClient } = require('../redis');
const adminPageSession = require('../adminPageSession');

const CACHE_TTL = SERVER.authCacheTtlSeconds;
const CACHE_PREFIX = 'auth:tok:';

const BAD_TTL = 30;
const BAD_PREFIX = 'auth:bad:';

const MEM_CACHE_MAX = 5000;
const _memCache = new Map();
const _memBadCache = new Map();

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function cacheGet(tokenHash) {
  if (CACHE_TTL <= 0) return null;
  if (redisClient) {
    try {
      const raw = await redisClient.get(CACHE_PREFIX + tokenHash);
      return raw ? JSON.parse(raw) : null;
    } catch (err) {
      logger.warn('auth', `Redis cache read failed: ${err.message}`);
      return null;
    }
  }
  const entry = _memCache.get(tokenHash);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) { _memCache.delete(tokenHash); return null; }
  return entry.user;
}

async function cacheSet(tokenHash, user) {
  if (CACHE_TTL <= 0) return;
  if (redisClient) {
    try {
      await redisClient.set(CACHE_PREFIX + tokenHash, JSON.stringify(user), 'EX', CACHE_TTL);
    } catch (err) {
      logger.warn('auth', `Redis cache write failed: ${err.message}`);
    }
    return;
  }
  if (_memCache.size >= MEM_CACHE_MAX) {
    const oldestKey = _memCache.keys().next().value;
    if (oldestKey !== undefined) _memCache.delete(oldestKey);
  }
  _memCache.set(tokenHash, { user, expiresAt: Date.now() + CACHE_TTL * 1000 });
}

async function badCacheHas(tokenHash) {
  if (redisClient) {
    try { return !!(await redisClient.get(BAD_PREFIX + tokenHash)); }
    catch { return false; }
  }
  const exp = _memBadCache.get(tokenHash);
  if (!exp) return false;
  if (exp <= Date.now()) { _memBadCache.delete(tokenHash); return false; }
  return true;
}

async function badCacheSet(tokenHash) {
  if (redisClient) {
    try { await redisClient.set(BAD_PREFIX + tokenHash, '1', 'EX', BAD_TTL); } catch {}
    return;
  }
  if (_memBadCache.size >= MEM_CACHE_MAX) {
    const oldestKey = _memBadCache.keys().next().value;
    if (oldestKey !== undefined) _memBadCache.delete(oldestKey);
  }
  _memBadCache.set(tokenHash, Date.now() + BAD_TTL * 1000);
}


const VERIFY_TIMEOUT_MS = 5000;
function httpsGet(hostname, path, headers) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, path, method: 'GET', headers }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(raw) }); }
        catch { resolve({ status: res.statusCode, data: raw }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(VERIFY_TIMEOUT_MS, () => req.destroy(new Error('auth verify timed out')));
    req.end();
  });
}

function _mfaGate(req, res, user) {
  const m = user.mfa || { aal: 'aal1', enrolled: false };
  if (!req._allowAal1 && mfaRequired(m)) {
    res.status(401).json({ error: 'Two-step verification required', code: 'mfa_required' });
    return false;
  }
  return true;
}

async function authenticate(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or malformed Authorization header' });
  }

  const token = authHeader.slice(7);
  if (adminPageSession.isPageToken(token)) {
    return res.status(401).json({ error: 'This sign-in only opens the admin page.', code: 'page_session' });
  }
  const tokenHash = hashToken(token);

  try {
    const cachedUser = await cacheGet(tokenHash);
    if (cachedUser) {
      if (cachedUser.mfa) {
        if (!_mfaGate(req, res, cachedUser)) return;
        if (!(await companyGate.gate(req, res, cachedUser))) return;
        req.user = cachedUser;
        if (process.env.SENTRY_DSN) {
          Sentry.setUser({ id: cachedUser.sub, email: cachedUser.email || undefined });
        }
        return next();
      }
    }

    if (await badCacheHas(tokenHash)) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    const targets = targetsForToken(token);

    let result = null;
    let accepted = null;
    let lastNetworkError = null;
    for (const target of targets) {
      let attempt;
      try {
        attempt = await httpsGet(target.hostname, '/auth/v1/user', {
          'Authorization': `Bearer ${token}`,
          ...apiKeyHeader(target.key),
        });
      } catch (e) {
        lastNetworkError = e;
        logger.warn('auth', `issuer ${target.label} (${target.hostname}) unreachable: ${e.message}`);
        continue;
      }
      if (!result) result = attempt;
      if (attempt.status === 200 && attempt.data?.id) {
        result = attempt;
        accepted = target;
        break;
      }
    }

    if (!accepted && !result && lastNetworkError) throw lastNetworkError;

    if (!accepted) {
      logger.warn('auth', `token verification failed: ${result?.status} (tried ${targets.map((t) => t.label).join(', ')})`);
      await badCacheSet(tokenHash);
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    if (accepted.label === 'legacy') legacyAuthAccepted();

    const user = result.data;
    const verdict = {
      sub:   user.id,
      email: user.email || null,
      name:  user.user_metadata?.full_name || user.user_metadata?.name || null,
      mfa:   { aal: sessionAal(token), enrolled: hasVerifiedFactor(user) },
    };

    await cacheSet(tokenHash, verdict);
    if (!_mfaGate(req, res, verdict)) return;
    if (!(await companyGate.gate(req, res, verdict))) return;
    req.user = verdict;

    if (process.env.SENTRY_DSN) {
      Sentry.setUser({ id: user.id, email: user.email || undefined });
    }

    next();
  } catch (err) {
    logger.warn('auth', `Auth middleware error: ${err.message}`);
    return res.status(401).json({ error: 'Authentication failed' });
  }
}

authenticate.allowAal1 = function allowAal1(req, _res, next) { req._allowAal1 = true; next(); };

authenticate.allowInactiveLicense = function allowInactiveLicense(req, _res, next) { req._allowInactiveLicense = true; next(); };

authenticate.invalidateToken = async function invalidateToken(token) {
  const h = hashToken(token);
  _memCache.delete(h);
  if (redisClient) { try { await redisClient.del(CACHE_PREFIX + h); } catch {} }
};

module.exports = authenticate;
