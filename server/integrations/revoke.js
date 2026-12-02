'use strict';


const REVOKE = {
  google: 'https://oauth2.googleapis.com/revoke',
};

const TIMEOUT_MS = 4000;

function canRevoke(provider) {
  return Object.prototype.hasOwnProperty.call(REVOKE, provider);
}

function tokenToRevoke({ refreshToken, accessToken }) {
  return refreshToken || accessToken || null;
}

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
    return { ok: res.ok || res.status === 400, status: res.status };
  } catch (e) {
    return { ok: false, status: e && e.name === 'AbortError' ? 'timeout' : 'error' };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { canRevoke, tokenToRevoke, revokeGrant, REVOKE, TIMEOUT_MS };
