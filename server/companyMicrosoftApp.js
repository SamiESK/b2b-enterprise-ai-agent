'use strict';


const { pool } = require('./db');
const crypto = require('./integrations/crypto');
const { PROVIDERS, APP_LOOPBACK_PORT, MICROSOFT_GRAPH_PERMISSIONS } = require('./integrations/config');
const logger = require('./logger');

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const REDIRECT_URI = `http://localhost:${APP_LOOPBACK_PORT}/oauth-callback`;

const OPENID_PERMISSIONS = ['openid', 'profile', 'email', 'offline_access'];
const PERMISSIONS = [...OPENID_PERMISSIONS, ...MICROSOFT_GRAPH_PERMISSIONS];

const STATUSES = Object.freeze(['ok', 'secret_rejected', 'secret_expired', 'app_missing', 'tenant_missing']);

const authority = (tenantId) => `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0`;

const MESSAGES = {
  not_found: 'No such organization.',
  client_id_malformed: "That doesn't look like an Application (client) ID. Copy it from the app's Overview page in Microsoft Entra.",
  tenant_id_malformed: "That doesn't look like a Directory (tenant) ID. Copy it from the app's Overview page in Microsoft Entra.",
  secret_missing: 'Paste the client secret’s Value.',
  secret_malformed: "That isn't a client secret's Value. Copy the Value column, not the Secret ID.",
  secret_rejected: "Microsoft didn't accept that secret for this app. Copy the Value (not the Secret ID) of a secret made for this app, or make a new one.",
  secret_expired: 'That secret has expired. Make a new one in Microsoft Entra (the app → Certificates & secrets) and paste its Value.',
  app_missing: "Microsoft has no app with that Application (client) ID in that directory. Check both IDs on the app's Overview page.",
  tenant_missing: "Microsoft doesn't know that Directory (tenant) ID. Copy it again from the app's Overview page.",
  check_unavailable: "Microsoft couldn't be reached to check it. Try again in a moment.",
  check_failed: (aadsts) => `Microsoft refused it${aadsts ? ` (${aadsts})` : ''}. Check the three values and try again.`,
  storage_unavailable: 'Saving it is not available right now. Try again later.',
};

function httpError(status, code, aadsts) {
  const m = MESSAGES[code];
  const message = typeof m === 'function' ? m(aadsts) : (m || 'Something went wrong. Try again.');
  return Object.assign(new Error(message), { status, code });
}

function _id(companyId) {
  const id = String(companyId == null ? '' : companyId).trim();
  if (!GUID_RE.test(id)) throw httpError(404, 'not_found');
  return id.toLowerCase();
}

function _guid(v, code) {
  const s = String(v == null ? '' : v).trim();
  if (!GUID_RE.test(s)) throw httpError(400, code);
  return s.toLowerCase();
}

function _secret(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) throw httpError(400, 'secret_missing');
  if (GUID_RE.test(s) || s.length < 16 || s.length > 255 || /\s/.test(s)) throw httpError(400, 'secret_malformed');
  return s;
}

const hintOf = (secret) => `…${String(secret).slice(-4)}`;

function aadstsOf(text) {
  return (String(text || '').match(/AADSTS\d{4,7}/) || [])[0] || '';
}

function appStatusOf(text) {
  switch (aadstsOf(text)) {
    case 'AADSTS7000215': return 'secret_rejected';
    case 'AADSTS7000222': return 'secret_expired';
    case 'AADSTS700016': return 'app_missing';
    case 'AADSTS90002':
    case 'AADSTS900023': return 'tenant_missing';
    default: return null;
  }
}

async function checkWithMicrosoft({ clientId, tenantId, secret }, { fetchImpl = globalThis.fetch } = {}) {
  const body = new URLSearchParams({
    grant_type: 'client_credentials', client_id: clientId, client_secret: secret,
    scope: 'https://graph.microsoft.com/.default',
  });
  let res;
  let json = {};
  try {
    res = await fetchImpl(`${authority(tenantId)}/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(), signal: AbortSignal.timeout(10000),
    });
    json = await res.json().catch(() => ({}));
  } catch {
    return { ok: false, code: 'check_unavailable', aadsts: '' };
  }
  if (res.ok && json.access_token) return { ok: true };
  if (res.status >= 500 || res.status === 429) return { ok: false, code: 'check_unavailable', aadsts: '' };
  const said = `${json.error || ''} ${json.error_description || ''}`;
  return { ok: false, code: appStatusOf(said) || 'check_failed', aadsts: aadstsOf(said) };
}

function publicApp(row) {
  if (!row) return null;
  return {
    clientId: row.client_id,
    tenantId: row.tenant_id,
    secretHint: row.secret_hint || null,
    status: row.status,
    ready: row.status === 'ok',
    setBy: row.set_by_email ? { name: row.set_by_name || null, email: row.set_by_email } : null,
    checkedAt: row.checked_at || null,
    updatedAt: row.updated_at || null,
  };
}

async function _row(id, db = pool) {
  const { rows } = await db.query(
    `SELECT a.*, u.name AS set_by_name, u.email AS set_by_email
       FROM company_ms365_apps a LEFT JOIN users u ON u.id = a.set_by
      WHERE a.company_id = $1`,
    [id]
  );
  return rows[0] || null;
}

function _usable(row) {
  if (!row) return null;
  const secret = crypto.isConfigured() ? crypto.decrypt(row.secret_enc) : null;
  return {
    companyId: row.company_id,
    clientId: row.client_id,
    tenantId: row.tenant_id,
    secret: secret || null,
    status: row.status,
    usable: !!secret && row.status === 'ok',
  };
}

async function readApp(companyId, { db = pool } = {}) {
  return _usable(await _row(_id(companyId), db));
}

async function appForUser(userId, { db = pool } = {}) {
  if (!userId) return null;
  const { rows } = await db.query(
    `SELECT a.* FROM company_ms365_apps a
       JOIN company_members m ON m.company_id = a.company_id
      WHERE m.user_id = $1`,
    [userId]
  );
  return _usable(rows[0] || null);
}

async function ready(companyId, { db = pool } = {}) {
  try {
    const app = await readApp(companyId, { db });
    return !!(app && app.usable);
  } catch { return false; }
}

async function getApp(companyId, { db = pool } = {}) {
  const id = _id(companyId);
  const [row, n] = await Promise.all([
    _row(id, db),
    db.query(
      `SELECT COUNT(*)::int AS n FROM user_integrations i
         JOIN company_members m ON m.user_id = i.user_id
        WHERE m.company_id = $1 AND i.provider = 'microsoft'`,
      [id]
    ),
  ]);
  return { app: publicApp(row), connected: (n.rows[0] && n.rows[0].n) || 0, redirectUri: REDIRECT_URI, permissions: PERMISSIONS };
}

async function _forgetConnections(id, db = pool) {
  const { rows } = await db.query(
    `DELETE FROM user_integrations i USING company_members m
      WHERE m.user_id = i.user_id AND m.company_id = $1 AND i.provider = 'microsoft'
      RETURNING i.user_id`,
    [id]
  );
  try {
    const { invalidateCache } = require('./integrations/dataFetchers');
    for (const r of rows) invalidateCache(r.user_id);
  } catch { }
  return rows.length;
}

async function saveApp(companyId, { clientId, tenantId, secret } = {}, { setBy = null, check = checkWithMicrosoft, db = pool } = {}) {
  const id = _id(companyId);
  if (!crypto.isConfigured()) throw httpError(503, 'storage_unavailable');
  const prev = await _row(id, db);
  const given = (v) => v != null && String(v).trim() !== '';
  const cid = given(clientId) || !prev ? _guid(clientId, 'client_id_malformed') : prev.client_id;
  const tid = given(tenantId) || !prev ? _guid(tenantId, 'tenant_id_malformed') : prev.tenant_id;
  const sameApp = !!prev && prev.client_id === cid && prev.tenant_id === tid;
  let sec;
  if (given(secret)) sec = _secret(secret);
  else if (sameApp) sec = crypto.decrypt(prev.secret_enc) || _secret('');
  else sec = _secret('');

  const r = await check({ clientId: cid, tenantId: tid, secret: sec });
  if (!r.ok) {
    if (sameApp && !given(secret) && STATUSES.includes(r.code)) await markStatus(id, r.code, { db });
    throw httpError(r.code === 'check_unavailable' ? 503 : 400, r.code, r.aadsts);
  }
  try {
    await db.query(
      `INSERT INTO company_ms365_apps (company_id, client_id, tenant_id, secret_enc, secret_hint, status, set_by, checked_at)
       VALUES ($1, $2, $3, $4, $5, 'ok', $6, NOW())
       ON CONFLICT (company_id) DO UPDATE
         SET client_id = EXCLUDED.client_id, tenant_id = EXCLUDED.tenant_id,
             secret_enc = EXCLUDED.secret_enc, secret_hint = EXCLUDED.secret_hint,
             status = 'ok', set_by = EXCLUDED.set_by, checked_at = NOW(), updated_at = NOW()`,
      [id, cid, tid, crypto.encrypt(sec), hintOf(sec), setBy || null]
    );
  } catch (err) {
    if (err && err.code === '23503') throw httpError(404, 'not_found');
    throw err;
  }
  const signedOut = prev && !sameApp ? await _forgetConnections(id, db) : 0;
  logger.info('company-ms365', `company ${id}: Microsoft 365 app ${prev ? (sameApp ? (given(secret) ? 'secret replaced' : 'checked again') : 'changed') : 'set up'} (tenant ${tid})${signedOut ? `, ${signedOut} connection(s) signed out` : ''}`);
  return { ...(await getApp(id, { db })), signedOut, changed: !prev ? 'set_up' : (!sameApp ? 'app' : (given(secret) ? 'secret' : 'checked')) };
}

async function removeApp(companyId, { db = pool } = {}) {
  const id = _id(companyId);
  const { rowCount } = await db.query('DELETE FROM company_ms365_apps WHERE company_id = $1', [id]);
  const signedOut = rowCount ? await _forgetConnections(id, db) : 0;
  if (rowCount) logger.info('company-ms365', `company ${id}: Microsoft 365 app removed${signedOut ? `, ${signedOut} connection(s) signed out` : ''}`);
  return { removed: rowCount > 0, signedOut };
}

async function markStatus(companyId, status, { db = pool } = {}) {
  if (!companyId || !GUID_RE.test(String(companyId)) || !STATUSES.includes(status)) return false;
  const { rowCount } = await db.query(
    `UPDATE company_ms365_apps SET status = $2, checked_at = NOW(), updated_at = NOW()
      WHERE company_id = $1 AND status <> $2`,
    [String(companyId).toLowerCase(), status]
  );
  if (rowCount) {
    (status === 'ok' ? logger.info : logger.warn)('company-ms365', `company ${companyId}: Microsoft 365 app is now ${status}`);
  }
  return rowCount > 0;
}

function providerFor(app) {
  return {
    ...PROVIDERS.microsoft,
    authUrl: `${authority(app.tenantId)}/authorize`,
    tokenUrl: `${authority(app.tenantId)}/token`,
    clientId: () => app.clientId,
    clientSecret: () => app.secret,
  };
}

async function forRequest(req, { db = pool } = {}) {
  const company = req && req.company;
  if (!company || !company.id) {
    return { ok: false, status: 409, code: 'microsoft_company_only', error: 'Microsoft 365 connects in your organization’s app.' };
  }
  const admin = company.role === 'admin';
  const app = await readApp(company.id, { db });
  if (!app) {
    return { ok: false, status: 409, code: 'microsoft_not_set_up', error: admin
      ? 'Set up Microsoft 365 first: Admin › Data sources › Microsoft 365.'
      : 'Your organization hasn’t set up Microsoft 365 yet. Ask your admin.' };
  }
  if (!app.usable) {
    return { ok: false, status: 409, code: 'microsoft_needs_admin', error: admin
      ? 'Microsoft 365 needs attention: Admin › Data sources › Microsoft 365.'
      : 'Microsoft 365 needs attention from your admin. Ask them to check it in Admin › Data sources.' };
  }
  return { ok: true, app, cfg: providerFor(app) };
}

function itGuide({ companyName, redirectUri = REDIRECT_URI, permissions = PERMISSIONS } = {}) {
  const org = String(companyName || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) || 'your organization';
  const appName = `${org} AI Assistant`;
  return [
    `Microsoft 365 for ${org}'s AI app: setup for IT`,
    '',
    'This lets people at ' + org + ' sign in with Microsoft and connect their own Outlook mail, calendar and OneDrive to the app. It uses delegated permissions only: each person reaches only their own mail, calendar and files. About 15 minutes; it needs an Application Administrator, Cloud Application Administrator or Global Administrator.',
    '',
    '1. Register the app',
    '   Microsoft Entra admin center (entra.microsoft.com) → Identity → Applications → App registrations → New registration.',
    `   - Name: what people will see when they sign in, for example "${appName}".`,
    '   - Supported account types: Accounts in this organizational directory only (Single tenant).',
    `   - Redirect URI: platform Web, ${redirectUri}`,
    '   Select Register. Keep the Overview page open: it shows the Application (client) ID and the Directory (tenant) ID.',
    '',
    '2. Make a client secret',
    '   Certificates & secrets → Client secrets → New client secret. Choose an expiry (up to 24 months) and select Add.',
    '   Copy the Value column right away (it is shown once). Not the Secret ID.',
    '',
    '3. Add the permissions and grant them',
    '   API permissions → Add a permission → Microsoft Graph → Delegated permissions. Add:',
    `   ${permissions.join(', ')}`,
    '   (User.Read is usually there already.) Then select "Grant admin consent" for your organization, so nobody is asked to approve anything.',
    '',
    '4. Optional',
    '   - Branding & properties: add your logo. People see it on Microsoft’s sign-in page.',
    '   - Token configuration → Add optional claim → ID → email and xms_edov. This matters only if people’s sign-in names differ from the email addresses they were invited at.',
    '   - To let only some people use it: Enterprise applications → the app → Properties → Assignment required = Yes, then add them under Users and groups.',
    '',
    `5. Give the app its three values`,
    `   An admin in ${org}'s app opens Admin › Data sources › Microsoft 365 and pastes the Application (client) ID, the Directory (tenant) ID and the secret's Value. The app checks them with Microsoft before saving them, encrypted. The secret never needs to be emailed.`,
    '',
    'Later',
    '   Before the secret expires, make a new one and paste its Value in the same place (Replace secret). Nobody has to connect again.',
    '   To switch it off, remove it there, or delete the app registration in Entra.',
  ].join('\n');
}

module.exports = {
  REDIRECT_URI, PERMISSIONS, OPENID_PERMISSIONS, STATUSES, MESSAGES, GUID_RE,
  authority, aadstsOf, appStatusOf, checkWithMicrosoft, publicApp,
  readApp, appForUser, ready, getApp, saveApp, removeApp, markStatus, providerFor, forRequest, itGuide,
  httpError,
};
