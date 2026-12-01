'use strict';

// dbPassword.js — the database password as a LIVE value, not a boot-time copy.
//
// RDS rotates the master password every 7 days (rds.tf,
// manage_master_user_password). ECS injects the current one into DB_PASSWORD
// when a task STARTS — which fixed deploys that landed after a rotation
// (dbConfig.js), but not a task that outlives one: its already-open
// connections keep working, and every NEW connection is refused with
// "password authentication failed". That is exactly what happened on
// 2026-09-10 01:37 UTC, 21 minutes after the scheduled rotation, on tasks
// started five hours earlier. With a 30-second idle timeout every request
// after a quiet spell needs a new connection, so the service degrades toward
// an outage until someone rolls it.
//
// So when DB_SECRET_ARN is set (ecs.tf), the pool asks THIS module for the
// password on every new connection. The value comes from the RDS-managed
// secret via Secrets Manager, cached for a short TTL, and the cache is dropped
// the moment a connection is refused so the very next attempt re-reads. A
// rotation is then a non-event: at worst one connection attempt fails and
// the retry (db.js) succeeds with the new password.
//
// Without DB_SECRET_ARN (local, CI, staging before cutover) it is the static
// DB_PASSWORD / DATABASE_URL value, unchanged.

const TTL_MS = parseInt(process.env.DB_PASSWORD_TTL_MS, 10) || 5 * 60_000;

/**
 * Build a resolver. Pure apart from the injected fetcher, so it can be unit
 * tested without AWS.
 * @param {object} o
 * @param {string|undefined} o.secretArn     DB_SECRET_ARN — enables live reads
 * @param {string|undefined} o.staticPassword the boot-time value (fallback)
 * @param {() => Promise<string>} o.fetch     reads the secret → password
 * @param {() => number} [o.now]
 * @param {number} [o.ttlMs]
 */
function createResolver({ secretArn, staticPassword, fetch, now = Date.now, ttlMs = TTL_MS, log }) {
  let cached = null;      // { value, at }
  let inflight = null;    // one fetch at a time; concurrent callers share it

  async function get() {
    if (!secretArn) return staticPassword;
    if (cached && now() - cached.at < ttlMs) return cached.value;
    if (!inflight) {
      inflight = fetch()
        .then((value) => { cached = { value, at: now() }; return value; })
        .catch((e) => {
          // Secrets Manager unreachable: keep serving the last good value (or
          // the boot-time one) rather than taking the pool down with it.
          if (log) log.warn('db', `password read from Secrets Manager failed (${e.message}) — using ${cached ? 'cached' : 'boot-time'} value`);
          if (cached) return cached.value;
          if (staticPassword) return staticPassword;
          throw e;
        })
        .finally(() => { inflight = null; });
    }
    return inflight;
  }

  /** Drop the cache — called when a connection is refused (28P01). */
  function invalidate() { cached = null; }

  return { get, invalidate, live: !!secretArn };
}

/** The AWS fetcher: reads the RDS-managed secret's `password` field. */
function awsFetcher(secretArn) {
  let client = null;
  return async () => {
    if (!client) {
      const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');
      client = new SecretsManagerClient({});
    }
    const { GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
    const out = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
    const parsed = JSON.parse(out.SecretString || '{}');
    if (!parsed.password) throw new Error('secret has no password field');
    return parsed.password;
  };
}

/** pg's "invalid_password" — the only failure that means "re-read the secret". */
const isAuthFailure = (err) => !!err && (err.code === '28P01' || /password authentication failed/i.test(err.message || ''));

let _default = null;
function defaultResolver() {
  if (_default) return _default;
  const secretArn = process.env.DB_SECRET_ARN || '';
  const staticPassword = process.env.DB_PASSWORD || undefined;
  let log = null; try { log = require('./logger'); } catch {}
  _default = createResolver({ secretArn, staticPassword, fetch: secretArn ? awsFetcher(secretArn) : async () => staticPassword, log });
  return _default;
}

module.exports = { createResolver, awsFetcher, isAuthFailure, defaultResolver, TTL_MS };
