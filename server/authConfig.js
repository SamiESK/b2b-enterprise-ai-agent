'use strict';

/**
 * authConfig.js — where the auth server's address and keys come from.
 *
 * ONE place, for two reasons.
 *
 * THE NAMES ARE WRONG AND ARE BEING FIXED. Auth ran on hosted Supabase until
 * 2026-08-31; it now runs on GoTrue in our own ECS (ADR 0008). GoTrue is the
 * server Supabase Auth was built on, so every path stayed identical and the
 * SUPABASE_* variable names came along meaning nothing but history. AUTH_* is
 * what they are called now.
 *
 * The SUPABASE_* fallbacks these functions carried through the rename are gone:
 * every environment now sets AUTH_* (task definition qm-production-api:5), and
 * the old secrets are deleted. They existed because code and infrastructure
 * cannot change in one deploy — not as a permanent second spelling.
 *
 * NOT here: LEGACY_AUTH_URL / LEGACY_AUTH_ANON_KEY. Those are the RETIRING
 * issuer during a migration between two auth servers and were named correctly to
 * begin with — see authIssuers.js.
 */

/** Base URL of the auth server, e.g. https://api.tryquickmind.com. */
function authUrl() {
  return process.env.AUTH_URL;
}

/**
 * The public client key.
 *
 * Standalone GoTrue does not enforce the `apikey` header that Supabase's API
 * gateway did, so this is inert against our own issuer — but it is still the
 * correct key for a legacy Supabase issuer while one is configured, and both
 * clients still send it. It is not dead config until that is gone.
 */
function authAnonKey() {
  return process.env.AUTH_ANON_KEY;
}

/**
 * The admin key, for GoTrue's `/auth/v1/admin/*` endpoints.
 *
 * Only the account-deletion path uses it (routes/authRoutes.js), and it is
 * OPTIONAL by design: without it the app data is still deleted and only the
 * dormant login identity survives. Never send this to a client.
 */
function authServiceKey() {
  return process.env.AUTH_SERVICE_KEY;
}

/**
 * Where to send a request, and what to send with it. Throws without an address,
 * because there is nothing useful to do with none.
 *
 * THE KEY IS OPTIONAL, and that is the point. Standalone GoTrue does not enforce
 * the `apikey` header — that check belonged to Supabase's API gateway, which is
 * no longer in the path. The key is only still meaningful for a legacy Supabase
 * issuer, which does demand it. So it is required exactly as long as such an
 * issuer is configured, and not one deploy longer: with LEGACY_AUTH_URL cleared,
 * AUTH_ANON_KEY can be deleted outright rather than lingering as an
 * `sb_publishable_…` string nothing reads.
 *
 * Callers must omit the header when this comes back undefined — sending
 * `apikey: undefined` puts the literal string "undefined" on the wire.
 */
function authConfig() {
  const url = authUrl();
  if (!url) throw new Error('AUTH_URL must be set.');
  return { url, anonKey: authAnonKey() };
}

/**
 * Headers for a call to an auth server: bearer/content-type belong to the
 * caller, the apikey question is answered here so no caller has to remember
 * that an absent key means OMIT rather than send empty.
 */
function apiKeyHeader(key) {
  return key ? { apikey: key } : {};
}

module.exports = { authUrl, authAnonKey, authServiceKey, authConfig, apiKeyHeader };
