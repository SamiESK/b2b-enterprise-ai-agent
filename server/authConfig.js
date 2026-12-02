'use strict';


function authUrl() {
  return process.env.AUTH_URL;
}

function authAnonKey() {
  return process.env.AUTH_ANON_KEY;
}

function authServiceKey() {
  return process.env.AUTH_SERVICE_KEY;
}

function authConfig() {
  const url = authUrl();
  if (!url) throw new Error('AUTH_URL must be set.');
  return { url, anonKey: authAnonKey() };
}

function apiKeyHeader(key) {
  return key ? { apikey: key } : {};
}

module.exports = { authUrl, authAnonKey, authServiceKey, authConfig, apiKeyHeader };
