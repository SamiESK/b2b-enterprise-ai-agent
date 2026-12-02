'use strict';


const { authUrl, authAnonKey } = require('./authConfig');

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

function targetsForToken(token) {
  const primary = {
    label: 'primary',
    hostname: hostOf(authUrl()),
    key: authAnonKey(),
  };
  const legacy = {
    label: 'legacy',
    hostname: hostOf(process.env.LEGACY_AUTH_URL),
    key: process.env.LEGACY_AUTH_ANON_KEY || authAnonKey(),
  };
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

function migrationActive() {
  return Boolean(hostOf(process.env.LEGACY_AUTH_URL));
}

module.exports = { decodeIssuer, targetsForToken, migrationActive };
