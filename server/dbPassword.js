'use strict';


const TTL_MS = parseInt(process.env.DB_PASSWORD_TTL_MS, 10) || 5 * 60_000;

function createResolver({ secretArn, staticPassword, fetch, now = Date.now, ttlMs = TTL_MS, log }) {
  let cached = null;
  let inflight = null;

  async function get() {
    if (!secretArn) return staticPassword;
    if (cached && now() - cached.at < ttlMs) return cached.value;
    if (!inflight) {
      inflight = fetch()
        .then((value) => { cached = { value, at: now() }; return value; })
        .catch((e) => {
          if (log) log.warn('db', `password read from Secrets Manager failed (${e.message}) — using ${cached ? 'cached' : 'boot-time'} value`);
          if (cached) return cached.value;
          if (staticPassword) return staticPassword;
          throw e;
        })
        .finally(() => { inflight = null; });
    }
    return inflight;
  }

  function invalidate() { cached = null; }

  return { get, invalidate, live: !!secretArn };
}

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
