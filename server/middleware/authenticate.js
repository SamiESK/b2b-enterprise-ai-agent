'use strict';

/**
 * authenticate.js — JWT verification middleware.
 *
 * Verifies access tokens by calling the auth server's /auth/v1/user endpoint.
 * This approach requires no JWT secret — the auth server verifies the token for us.
 *
 * To avoid a network round-trip on every authenticated request, successful
 * verifications are cached for SERVER.authCacheTtlSeconds (default 300s),
 * keyed by a SHA-256 hash of the token. Redis is used when REDIS_URL is set so
 * the cache is shared across clustered workers/instances; otherwise an in-memory
 * Map with the same TTL is used as a per-process fallback.
 *
 * Sets req.user = { sub, email, name, mfa: { aal, enrolled } } on success.
 * Returns 401 on any verification failure.
 *
 * TWO-STEP VERIFICATION IS ENFORCED HERE (ADR 0010). GoTrue records whether a
 * session passed the second step (`aal` claim) and whether the user has a
 * verified factor (/user → factors), but it will happily issue and honour an
 * aal1 session for an enrolled user — refusing that is the application's job.
 * So: enrolled + not aal2 → 401 `mfa_required`. Fails closed, like every other
 * auth gate in this API. Routes that must work at aal1 for an enrolled user —
 * exactly the ones that complete or recover the second step — opt out with
 * `authenticate.allowAal1` ahead of this middleware.
 */
const { sessionAal, hasVerifiedFactor, mfaRequired } = require('../mfa');
// A company's people (ADR 0037): after the token, whether the company's license
// lets them in and, from a company's own app, whether they belong to it.
const companyGate = require('../companyGate');

const https  = require('https');
const crypto  = require('crypto');
const { targetsForToken } = require('../authIssuers');
const { legacyAuthAccepted } = require('../metrics');
// Address + keys live in ONE place; this file used to keep a second, drifting
// copy of the same reader (see authConfig.js).
const { authConfig, apiKeyHeader } = require('../authConfig');
const logger = require('../logger');
const Sentry = require('@sentry/node');
const { SERVER } = require('../config');
const { client: redisClient } = require('../redis');

const CACHE_TTL = SERVER.authCacheTtlSeconds;
const CACHE_PREFIX = 'auth:tok:';

// Negative cache: tokens that FAILED verification (expired/invalid) are
// remembered briefly so a client retrying with the same dead token gets
// bounced locally instead of costing an auth-server round-trip per request.
// Short TTL on purpose — a freshly-refreshed token has a different hash and
// is never affected; this only debounces retries of the same bad token.
const BAD_TTL = 30;
const BAD_PREFIX = 'auth:bad:';

// In-memory fallback when Redis is unavailable. Bounded to avoid unbounded growth.
const MEM_CACHE_MAX = 5000;
const _memCache = new Map(); // tokenHash -> { user, expiresAt }
const _memBadCache = new Map(); // tokenHash -> expiresAt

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
  // Bounded in-memory fallback: evict oldest entry when at capacity.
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


// Simple HTTPS GET helper with a hard timeout — without it, a slow/hanging
// auth server leaves every uncached auth check (and thus the whole request) stuck
// past the desktop client's 10s limit, surfacing as "API request timed out".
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

/** The gate, applied on the cached path and the fresh one alike. */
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
  const tokenHash = hashToken(token);

  try {
    // Fast path: previously-verified token still within its cache TTL.
    const cachedUser = await cacheGet(tokenHash);
    if (cachedUser) {
      // Entries written before `mfa` existed carry no verdict; treat them as
      // unread and verify afresh rather than assume "not enrolled".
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

    // Known-bad token retried within BAD_TTL — bounce locally, skip the auth server.
    if (await badCacheHas(tokenHash)) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    // While two issuers are live (ADR 0008), the token's own `iss` picks the
    // server that can validate it — see authIssuers.js. Outside the migration
    // this is a one-element list and behaves exactly as before.
    const targets = targetsForToken(token);

    let result = null;
    let accepted = null;
    let lastNetworkError = null;
    for (const target of targets) {
      // A TARGET THAT CANNOT BE REACHED IS NOT AN ANSWER, AND MUST NOT BE THE
      // WHOLE ANSWER. httpsGet rejects on a transport failure, and a retiring
      // issuer's hostname stops resolving the moment its project is deleted —
      // which is a planned event, not an outage. Unwrapped, that DNS failure
      // threw straight out of this loop and turned every request carrying an old
      // token into a 500, including ones the surviving issuer would have
      // answered perfectly well.
      let attempt;
      try {
        attempt = await httpsGet(target.hostname, '/auth/v1/user', {
          'Authorization': `Bearer ${token}`,
          ...apiKeyHeader(target.key),
        });
      } catch (e) {
        // Remember it and try the next one. If EVERY target fails this way we
        // rethrow below rather than answering 401: a network blip is not proof a
        // token is invalid, and treating it as one signs the whole userbase out.
        lastNetworkError = e;
        logger.warn('auth', `issuer ${target.label} (${target.hostname}) unreachable: ${e.message}`);
        continue;
      }
      // Keep the FIRST response for the rejection log below: with a matched
      // issuer there is only one, and with several the first is the primary,
      // which is the interesting one.
      if (!result) result = attempt;
      if (attempt.status === 200 && attempt.data?.id) {
        result = attempt;
        accepted = target;
        break;
      }
    }

    // Nothing answered at all — every target was unreachable. Throw, so this
    // surfaces as a server error and the caller retries, instead of a 401 that
    // says "your session is invalid" when the truth is "we could not ask".
    if (!accepted && !result && lastNetworkError) throw lastNetworkError;

    if (!accepted) {
      logger.warn('auth', `token verification failed: ${result?.status} (tried ${targets.map((t) => t.label).join(', ')})`);
      // A definitive rejection from the auth server — NOT a network error, which
      // throws above and is deliberately not cached. Debounce retries.
      await badCacheSet(tokenHash);
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    // Counts how much traffic still holds a legacy token. The migration ends
    // when this stops appearing, so it is the signal for retiring
    // LEGACY_AUTH_URL — without it that decision is pure guesswork.
    if (accepted.label === 'legacy') legacyAuthAccepted();

    const user = result.data;
    const verdict = {
      sub:   user.id,
      email: user.email || null,
      name:  user.user_metadata?.full_name || user.user_metadata?.name || null,
      // The session's level is in the token GoTrue just vouched for; whether a
      // second step exists to satisfy is in the /user answer.
      mfa:   { aal: sessionAal(token), enrolled: hasVerifiedFactor(user) },
    };

    // Cache the verdict either way — an enrolled user's aal1 token stays
    // refused for the TTL without another round trip — then apply the gate.
    await cacheSet(tokenHash, verdict);
    if (!_mfaGate(req, res, verdict)) return;
    if (!(await companyGate.gate(req, res, verdict))) return;
    req.user = verdict;

    // Set Sentry user context so every error captured downstream is tied to this user
    if (process.env.SENTRY_DSN) {
      Sentry.setUser({ id: user.id, email: user.email || undefined });
    }

    next();
  } catch (err) {
    logger.warn('auth', `Auth middleware error: ${err.message}`);
    return res.status(401).json({ error: 'Authentication failed' });
  }
}

/** Put BEFORE authenticate on a router whose routes must serve an enrolled
 *  user's aal1 session: the routes that finish or recover the second step. */
authenticate.allowAal1 = function allowAal1(req, _res, next) { req._allowAal1 = true; next(); };

/** Put BEFORE authenticate on the routes that must answer a member whose
 *  company's license is not active: the ones that say so (ADR 0037). */
authenticate.allowInactiveLicense = function allowInactiveLicense(req, _res, next) { req._allowInactiveLicense = true; next(); };

/** Forget a token's cached verdict — after a recovery unenrols the factor, the
 *  same token must not keep answering `mfa_required` for the rest of the TTL. */
authenticate.invalidateToken = async function invalidateToken(token) {
  const h = hashToken(token);
  _memCache.delete(h);
  if (redisClient) { try { await redisClient.del(CACHE_PREFIX + h); } catch {} }
};

module.exports = authenticate;
