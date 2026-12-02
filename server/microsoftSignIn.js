'use strict';


const crypto = require('crypto');
const { createRemoteJWKSet, jwtVerify } = require('jose');
const { authority, REDIRECT_URI } = require('./companyMicrosoftApp');

const CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const TENANT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
const SCOPE = 'openid profile email';
const STATE_TTL_S = 10 * 60;
const KEYS_URL = 'https://login.microsoftonline.com/common/discovery/v2.0/keys';
const REDIRECTS = [REDIRECT_URI];

let _keys = null;
function microsoftKeys() {
  if (!_keys) _keys = createRemoteJWKSet(new URL(KEYS_URL), { timeoutDuration: 5000, cooldownDuration: 30000, cacheMaxAge: 6 * 60 * 60 * 1000 });
  return _keys;
}
function _setKeysForTests(keys) { _keys = keys || null; }

const isRedirect = (u) => REDIRECTS.includes(String(u || ''));

function cleanAddress(v) {
  const e = String(v == null ? '' : v).trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : '';
}

function newSecrets(rand = crypto.randomBytes) {
  const codeVerifier = rand(32).toString('base64url');
  return {
    codeVerifier,
    codeChallenge: crypto.createHash('sha256').update(codeVerifier).digest('base64url'),
    nonce: rand(16).toString('hex'),
  };
}

function authorizeUrl({ app, state, nonce, codeChallenge, redirectUri, loginHint }) {
  const q = new URLSearchParams({
    client_id: String((app && app.clientId) || ''), response_type: 'code', response_mode: 'query', redirect_uri: redirectUri,
    scope: SCOPE, state: String(state || ''), nonce: String(nonce || ''),
    code_challenge: String(codeChallenge || ''), code_challenge_method: 'S256', prompt: 'select_account',
  });
  const hint = cleanAddress(loginHint);
  if (hint) q.set('login_hint', hint);
  return `${authority(app.tenantId)}/authorize?${q}`;
}

async function exchangeCode({ app, code, codeVerifier, redirectUri, fetchImpl = globalThis.fetch }) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code', client_id: String(app.clientId || ''), client_secret: String(app.secret || ''),
    code: String(code || ''), redirect_uri: String(redirectUri || ''), code_verifier: String(codeVerifier || ''), scope: SCOPE,
  });
  let res;
  let json = {};
  try {
    res = await fetchImpl(`${authority(app.tenantId)}/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(), signal: AbortSignal.timeout(10000),
    });
    json = await res.json().catch(() => ({}));
  } catch (e) {
    return { ok: false, reason: 'microsoft_failed', detail: `token endpoint: ${(e && e.message) || 'network'}` };
  }
  if (!res.ok || !json.id_token) {
    const said = String(json.error_description || '').split(/\r?\n/)[0].slice(0, 200);
    return { ok: false, reason: 'microsoft_failed', detail: `token endpoint ${res.status} ${json.error || ''} ${said}`.trim() };
  }
  return { ok: true, idToken: String(json.id_token) };
}

const _truthy = (v) => v === true || v === 1 || v === '1' || v === 'true';
const _list = (v) => (Array.isArray(v) ? v : (v == null ? [] : [v]));

function vouchedAddresses(c = {}) {
  const out = [];
  const add = (v) => { const e = cleanAddress(v); if (e && !out.includes(e)) out.push(e); };
  const upn = String(c.preferred_username || '');
  if (!/#EXT#/i.test(upn)) add(upn);
  if (_truthy(c.xms_edov)) add(c.email);
  for (const v of [..._list(c.verified_primary_email), ..._list(c.verified_secondary_email)]) add(v);
  return out;
}

async function readIdToken(idToken, { clientId, tenantId, nonce, keys = microsoftKeys(), now = Date.now() } = {}) {
  let payload;
  try {
    ({ payload } = await jwtVerify(String(idToken || ''), keys, {
      audience: String(clientId || ''), algorithms: ['RS256'], clockTolerance: 300, maxTokenAge: '15m', currentDate: new Date(now),
    }));
  } catch (e) {
    return { ok: false, reason: 'microsoft_failed', detail: `id_token: ${(e && (e.code || e.message)) || 'unreadable'}` };
  }
  const tid = String(payload.tid || '').toLowerCase();
  if (!TENANT_RE.test(tid)) return { ok: false, reason: 'microsoft_failed', detail: 'id_token: no tenant' };
  if (payload.iss !== `https://login.microsoftonline.com/${tid}/v2.0`) return { ok: false, reason: 'microsoft_failed', detail: 'id_token: the issuer is not its tenant' };
  if (!nonce || payload.nonce !== nonce) return { ok: false, reason: 'microsoft_failed', detail: 'id_token: not this sign-in (nonce)' };
  if (tid === CONSUMER_TENANT) return { ok: false, reason: 'microsoft_personal' };
  if (!tenantId || tid !== String(tenantId).toLowerCase()) return { ok: false, reason: 'microsoft_other_org', detail: `id_token: tenant ${tid}` };
  return {
    ok: true,
    tenantId: tid,
    objectId: String(payload.oid || ''),
    name: String(payload.name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120) || null,
    addresses: vouchedAddresses(payload),
  };
}

async function pickAddress(companyId, addresses, eligibility) {
  let refusal = null;
  for (const email of addresses) {
    const el = await eligibility(companyId, email);
    if (el && el.ok) return { ok: true, email, eligibility: el };
    const reason = (el && el.reason) || 'not_invited';
    if (!refusal || (refusal.reason === 'not_invited' && reason !== 'not_invited')) refusal = { ok: false, reason, email };
  }
  return refusal || { ok: false, reason: 'microsoft_no_address', email: null };
}

module.exports = {
  isRedirect, newSecrets, authorizeUrl, exchangeCode, readIdToken, vouchedAddresses, pickAddress,
  microsoftKeys, _setKeysForTests,
  SCOPE, STATE_TTL_S, REDIRECTS, CONSUMER_TENANT, KEYS_URL,
};
