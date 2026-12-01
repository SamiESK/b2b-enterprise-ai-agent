'use strict';

/**
 * microsoftSignIn.js — "Continue with Microsoft" in a company's app (ADR 0043,
 * addendum 2026-11-08).
 *
 * "We also want an option to sign in using a Microsoft account … if the
 * username matches who got invited it should work" (the owner, 2026-11-08). A
 * company's people sign in with an emailed code (companyAuth.js); this is the
 * other way in, for an organization on Microsoft 365. The person signs in at
 * Microsoft. When the work account is an address that may sign in to the
 * company (a member already, an open invitation, or the company's email domain
 * where its admins allow it: companies.signInEligibility, the code's own rule),
 * they get the session a code would have given (companyAuth.sessionForEmail).
 *
 * It runs on the COMPANY'S OWN Microsoft app (companyMicrosoftApp.js, ADR 0043
 * addendum 2026-11-08), against its own tenant only: Microsoft's page shows
 * the company's app, and an account of any other organization is turned away.
 * A company without an app offers no "Continue with Microsoft".
 *
 * What Microsoft's answer proves, and what it does not:
 *   - The id_token comes from Microsoft's token endpoint, to this server, in
 *     exchange for a code bound to this one sign-in by PKCE, and it carries
 *     the nonce this sign-in sent. Its signature is checked against
 *     Microsoft's published keys, its audience is the company's app, its
 *     issuer is the company's own tenant, and it is fresh.
 *   - A personal Microsoft account (the consumers tenant) is refused, and so
 *     is an account whose token names any tenant but the company's.
 *   - An address counts only where Microsoft vouches that the person's
 *     organization owns it: the sign-in name (`preferred_username`, the UPN,
 *     whose domain the tenant had to prove it owns), an `email` marked
 *     `xms_edov` (its domain verified by the tenant), or a
 *     `verified_primary_email` / `verified_secondary_email`. A bare `email` is
 *     whatever an admin of ANY tenant typed into a profile, so on its own it
 *     never signs anyone in as that address ("nOAuth", 2023).
 *
 * Nothing is kept from Microsoft: no token, no profile but the name. The
 * account is the address, as with a code. Tested in
 * __tests__/microsoft-signin.test.js.
 */

const crypto = require('crypto');
const { createRemoteJWKSet, jwtVerify } = require('jose');
const { authority, REDIRECT_URI } = require('./companyMicrosoftApp');

const CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const TENANT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
// Who the person is, nothing more: no mail, no calendar, no files.
const SCOPE = 'openid profile email';
// From the click to the account picked, perhaps with a second factor.
const STATE_TTL_S = 10 * 60;
// One key set for every tenant's tokens (Microsoft identity platform, v2).
const KEYS_URL = 'https://login.microsoftonline.com/common/discovery/v2.0/keys';
// The app's own loopback, as the company's IT registered it on their app
// (companyMicrosoftApp.itGuide): the only place a sign-in may come back to.
const REDIRECTS = [REDIRECT_URI];

let _keys = null;
/** Microsoft's signing keys, fetched once and kept (jose refetches a key it has not seen). */
function microsoftKeys() {
  if (!_keys) _keys = createRemoteJWKSet(new URL(KEYS_URL), { timeoutDuration: 5000, cooldownDuration: 30000, cacheMaxAge: 6 * 60 * 60 * 1000 });
  return _keys;
}
/** Tests: a local key set in place of Microsoft's (null puts Microsoft's back). */
function _setKeysForTests(keys) { _keys = keys || null; }

const isRedirect = (u) => REDIRECTS.includes(String(u || ''));

function cleanAddress(v) {
  const e = String(v == null ? '' : v).trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : '';
}

/** PKCE's pair and the nonce, new for each sign-in. */
function newSecrets(rand = crypto.randomBytes) {
  const codeVerifier = rand(32).toString('base64url');
  return {
    codeVerifier,
    codeChallenge: crypto.createHash('sha256').update(codeVerifier).digest('base64url'),
    nonce: rand(16).toString('hex'),
  };
}

/**
 * Microsoft's sign-in page for the company's app (`app`: companyMicrosoftApp's
 * clientId and tenantId), on its own tenant. The typed address, if any, is
 * offered as the account.
 */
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

/**
 * The code for an id_token, as the company's app (a confidential client) with
 * the PKCE verifier. Never throws. A refusal keeps Microsoft's words in
 * `detail`, where companyMicrosoftApp.appStatusOf reads what it says about
 * the app (a secret refused or expired).
 */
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

/** The addresses an id_token's claims prove the person's organization owns, in order. */
function vouchedAddresses(c = {}) {
  const out = [];
  const add = (v) => { const e = cleanAddress(v); if (e && !out.includes(e)) out.push(e); };
  const upn = String(c.preferred_username || '');
  if (!/#EXT#/i.test(upn)) add(upn);                       // a guest's UPN is its host tenant's alias
  if (_truthy(c.xms_edov)) add(c.email);
  for (const v of [..._list(c.verified_primary_email), ..._list(c.verified_secondary_email)]) add(v);
  return out;
}

/**
 * Who signed in, from an id_token this sign-in received: issued to the
 * company's app (`clientId`) by the company's own tenant (`tenantId`).
 * { ok: true, tenantId, objectId, name, addresses } or { ok: false, reason, detail }.
 */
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
  // Only the company's own organization: its app is single tenant, and this
  // holds even if its IT made it multitenant.
  if (!tenantId || tid !== String(tenantId).toLowerCase()) return { ok: false, reason: 'microsoft_other_org', detail: `id_token: tenant ${tid}` };
  return {
    ok: true,
    tenantId: tid,
    objectId: String(payload.oid || ''),
    name: String(payload.name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120) || null,
    addresses: vouchedAddresses(payload),
  };
}

/**
 * The first address that may sign in to the company, by the code's own rule
 * (`eligibility` is companies.signInEligibility). With none, the most telling
 * refusal: the organization's own answer (paused, ended, every seat taken,
 * another organization) outranks "not invited".
 */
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
