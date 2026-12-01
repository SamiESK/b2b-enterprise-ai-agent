'use strict';

/**
 * revoke — take QuickMind's access back at the provider when a user
 * disconnects, not just forget our copy of the token.
 *
 * Deleting our row stops QuickMind using the grant, but the grant itself
 * stays in the user's Google Account under "Third-party apps with account
 * access" until they remove it there. Google's reviewers (and users) expect
 * Disconnect to end it. Revoking the REFRESH token revokes the whole grant —
 * every token issued under it — so that is the one sent; the access token is
 * the fallback for a row that never had one.
 *
 * Best effort by design: the disconnect has already happened by the time this
 * runs. A slow or failing provider must never make Disconnect fail.
 */

const REVOKE = {
  google: 'https://oauth2.googleapis.com/revoke',
};

const TIMEOUT_MS = 4000;

/** Can this provider's grant be revoked from our side? */
function canRevoke(provider) {
  return Object.prototype.hasOwnProperty.call(REVOKE, provider);
}

/** The token to send: refresh first (it ends the whole grant), else access. */
function tokenToRevoke({ refreshToken, accessToken }) {
  return refreshToken || accessToken || null;
}

/**
 * Revoke at the provider. Resolves { ok, status } — never throws.
 * `fetchImpl` is injectable for tests.
 */
async function revokeGrant(provider, tokens, { fetchImpl = globalThis.fetch } = {}) {
  const url = REVOKE[provider];
  const token = tokenToRevoke(tokens || {});
  if (!url || !token || typeof fetchImpl !== 'function') return { ok: false, status: 'skipped' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(),
      signal: ctrl.signal,
    });
    // 400 invalid_token = already revoked or expired: the grant is gone either way.
    return { ok: res.ok || res.status === 400, status: res.status };
  } catch (e) {
    return { ok: false, status: e && e.name === 'AbortError' ? 'timeout' : 'error' };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { canRevoke, tokenToRevoke, revokeGrant, REVOKE, TIMEOUT_MS };
