'use strict';

/**
 * authIssuers.js — which auth server should validate a given token.
 *
 * While migrating between two auth servers (ADR 0008) both are live at once, and
 * a token is only valid at the one that minted it: the JWT secrets differ and
 * cannot be made to match.
 *
 * Flipping AUTH_URL alone would therefore 401 every client already holding a
 * token from the old issuer — including installed desktop builds, which bake their auth URL
 * in at build time and cannot be reconfigured remotely. Accepting BOTH for the
 * length of the migration is what makes the cutover invisible to users.
 *
 * A JWT carries its issuer in the `iss` claim, so the right server can be chosen
 * exactly rather than by trying each in turn. Reading `iss` here is routing, not
 * authentication — nothing is trusted on the strength of it. The chosen server
 * still validates the signature, and an attacker who forges `iss` only picks
 * which server rejects them.
 *
 *   AUTH_URL / AUTH_ANON_KEY                the primary (authConfig.js)
 *   LEGACY_AUTH_URL / LEGACY_AUTH_ANON_KEY  the retiring one, while both are live
 *
 * Unset LEGACY_AUTH_URL to end the migration: tokens from the retired issuer
 * then fail closed, exactly as they should once nobody holds one.
 */

const { authUrl, authAnonKey } = require('./authConfig');

/** Decode a JWT payload WITHOUT verifying it. Routing only — never trust this. */
function decodeIssuer(token) {
  try {
    const payload = String(token).split('.')[1];
    if (!payload) return null;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof claims.iss === 'string' ? claims.iss : null;
  } catch {
    return null;
  }
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return null; }
}

/**
 * Auth servers to try for this token, best first.
 *
 * A matched issuer yields exactly one target — the others cannot validate it, so
 * trying them would only add latency and noise. An absent or unrecognised issuer
 * yields every configured target, which covers a malformed token and, more
 * usefully, an opaque refresh token that carries no claims at all.
 */
function targetsForToken(token) {
  const primary = {
    label: 'primary',
    hostname: hostOf(authUrl()),
    key: authAnonKey(),
  };
  const legacy = {
    label: 'legacy',
    hostname: hostOf(process.env.LEGACY_AUTH_URL),
    // Falls back to the primary key: GoTrue ignores apikey entirely, and the two
    // are the same value whenever only one anon key is in play.
    key: process.env.LEGACY_AUTH_ANON_KEY || authAnonKey(),
  };
  // VALID ON ITS ADDRESS ALONE. Requiring a key here silently dropped any issuer
  // without one — which, once GoTrue is the only issuer and AUTH_ANON_KEY has
  // been deleted as the dead Supabase leftover it is, means dropping ALL of them
  // and 401ing the entire app. GoTrue never reads the header; only a legacy
  // Supabase issuer does, and that one is configured with its key or not at all.
  const configured = [primary, legacy].filter((t) => t.hostname);
  if (!configured.length) {
    throw new Error('AUTH_URL and AUTH_ANON_KEY must be set.');
  }

  const issuerHost = hostOf(decodeIssuer(token));
  if (issuerHost) {
    const matched = configured.find((t) => t.hostname === issuerHost);
    if (matched) return [matched];
  }
  return configured;
}

/** True while two issuers are live — for logging and the /health migration view. */
function migrationActive() {
  return Boolean(hostOf(process.env.LEGACY_AUTH_URL));
}

module.exports = { decodeIssuer, targetsForToken, migrationActive };
