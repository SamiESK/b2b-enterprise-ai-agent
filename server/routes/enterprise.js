'use strict';


const express = require('express');
const router = express.Router();
const authenticate = require('../middleware/authenticate');
const companies = require('../companies');
const companyAuth = require('../companyAuth');
const { inviteEmail, codeEmail } = require('../companyEmails');
const { availableDownloads } = require('../companyDownloads');
const { sendMail } = require('../mailer');
const { upsertUser } = require('../db/users');
const { hit } = require('../rateLimit');
const { licenseState } = require('../enterpriseLicense');
const companyPolicies = require('../companyPolicies');
const companyFeatures = require('../companyFeatures');
const companyAudit = require('../companyAudit');
const { pool } = require('../db');
const logger = require('../logger');
const { generateState, consumeState } = require('../integrations/oauthState');
const microsoftSignIn = require('../microsoftSignIn');
const companyMicrosoftApp = require('../companyMicrosoftApp');

function audit(req, action, summary, meta) {
  companyAudit.record({ companyId: req.company && req.company.id, sub: req.user && req.user.sub, action, summary, meta }).catch(() => {});
}

async function personName(companyId, userId) {
  try {
    const { rows } = await pool.query(
      'SELECT u.name, u.email FROM company_members m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 AND m.user_id = $2',
      [companyId, userId]
    );
    return rows[0] ? (rows[0].name || rows[0].email) : 'someone';
  } catch { return 'someone'; }
}

function emailList(emails) {
  const a = emails.filter(Boolean);
  if (a.length <= 2) return a.join(' and ');
  if (a.length === 3) return `${a[0]}, ${a[1]} and ${a[2]}`;
  return `${a[0]}, ${a[1]} and ${a.length - 2} more`;
}

function apiBase() {
  return process.env.PUBLIC_API_URL || 'https://api.tryquickmind.com';
}

function sendError(res, e, where) {
  if (e && e.status && e.code) return res.status(e.status).json({ error: e.message, code: e.code });
  logger.warn('enterprise', `${where}: ${e && e.message}`);
  return res.status(500).json({ error: 'Something went wrong. Try again.', code: 'server_error' });
}

async function limited(res, ns, id, max, windowSeconds) {
  const r = await hit(ns, id, { max, windowSeconds });
  if (r.ok) return false;
  res.status(429).json({ error: 'Too many tries. Wait a few minutes and try again.', code: 'rate_limited' });
  return true;
}

const SIGN_IN_REFUSALS = {
  not_invited: { status: 403, error: "This email isn't invited. Ask your admin to invite you." },
  other_company: { status: 403, error: 'This email already belongs to another organization.' },
  seats_full: { status: 409, error: 'Every seat is taken. Ask your admin.' },
  license_paused: { status: 403, error: "Your organization's access is paused. Ask your admin." },
  license_ended: { status: 403, error: "Your organization's license has ended. Ask your admin." },
  license_not_started: { status: 403, error: "Your organization's license hasn't started yet." },
  company_missing: { status: 404, error: "This app isn't set up for an organization." },
  bad_email: { status: 400, error: 'Enter your work email address.' },
};
function refuse(res, reason) {
  const r = SIGN_IN_REFUSALS[reason] || { status: 403, error: "This email can't sign in here." };
  return res.status(r.status).json({ error: r.error, code: reason });
}

const CODE_REFUSALS = {
  no_code: 'That code has expired. Ask for a new one.',
  expired: 'That code has expired. Ask for a new one.',
  too_many_attempts: 'Too many tries. Ask for a new code.',
  wrong_code: "That code isn't right. Check the email and try again.",
};


router.get('/companies/:id/brand', async (req, res) => {
  try {
    const b = await companies.getBrand(req.params.id);
    if (!b) return res.status(404).json({ error: 'Not found', code: 'company_missing' });
    res.set('Cache-Control', 'no-cache');
    res.json({ ...b, microsoftSignIn: companyAuth.adminReady() && await companyMicrosoftApp.ready(b.id) });
  } catch (e) { sendError(res, e, 'brand'); }
});

router.get('/companies/:id/logo', async (req, res) => {
  try {
    const lg = await companies.getLogo(req.params.id);
    if (!lg) return res.status(404).end();
    res.set({
      'Content-Type': 'image/png',
      'Cache-Control': req.query.v === lg.hash ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Content-Security-Policy': "default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    res.send(lg.png);
  } catch (e) { sendError(res, e, 'logo'); }
});

router.post('/activate', async (req, res) => {
  try {
    if (await limited(res, 'ent-activate', req.ip, 10, 15 * 60)) return;
    const c = await companies.companyByKey(req.body && req.body.licenseKey);
    if (!c) return res.status(404).json({ error: "That license key isn't right. Check it and try again.", code: 'bad_key' });
    res.json({ company: c });
  } catch (e) { sendError(res, e, 'activate'); }
});

router.post('/sign-in/start', async (req, res) => {
  try {
    const companyId = String((req.body && req.body.companyId) || '');
    const email = companies.cleanEmail(req.body && req.body.email);
    if (!email) return refuse(res, 'bad_email');
    if (!companyAuth.adminReady()) return res.status(503).json({ error: 'Sign-in is not available right now.', code: 'auth_admin_unavailable' });
    if (await limited(res, 'ent-signin-ip', req.ip, 30, 15 * 60)) return;
    if (await limited(res, 'ent-signin-email', email, 5, 15 * 60)) return;
    const el = await companies.signInEligibility(companyId, email);
    if (!el.ok) return refuse(res, el.reason);
    const brand = await companies.getBrand(companyId);
    const code = await companyAuth.issueCode(companyId, email);
    const m = codeEmail({ company: brand, to: email, code, apiBase: apiBase() });
    const sent = await sendMail(m);
    if (!sent.ok) return res.status(502).json({ error: "We couldn't send the code. Try again in a minute.", code: 'mail_failed' });
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'sign-in/start'); }
});

router.post('/sign-in/verify', async (req, res) => {
  try {
    const companyId = String((req.body && req.body.companyId) || '');
    const email = companies.cleanEmail(req.body && req.body.email);
    if (!email) return refuse(res, 'bad_email');
    if (await limited(res, 'ent-verify-ip', req.ip, 60, 15 * 60)) return;
    const check = await companyAuth.checkCode(companyId, email, req.body && req.body.code);
    if (!check.ok) return res.status(400).json({ error: CODE_REFUSALS[check.reason] || CODE_REFUSALS.wrong_code, code: check.reason });

    const el = await companies.signInEligibility(companyId, email);
    if (!el.ok) return refuse(res, el.reason);

    await finishSignIn(res, companyId, email);
  } catch (e) {
    if (e && e.code && SIGN_IN_REFUSALS[e.code]) return refuse(res, e.code);
    sendError(res, e, 'sign-in/verify');
  }
});

async function finishSignIn(res, companyId, email, { name: fallbackName = null, via = '' } = {}) {
  await companyAuth.ensureAuthUser(email);
  const session = await companyAuth.sessionForEmail(email);
  const authUser = session.user || {};
  const name = (authUser.user_metadata && (authUser.user_metadata.full_name || authUser.user_metadata.name)) || fallbackName || null;
  const userId = await upsertUser(authUser.id, authUser.email || email, name);
  const joined = await companies.joinOnSignIn(companyId, userId, email);
  const brand = await companies.getBrand(companyId);
  logger.info('enterprise', `sign-in${via ? ` (${via})` : ''}: ${joined.joined ? 'joined' : 'returning'} ${joined.role} of ${companyId}`);
  res.json({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_in: session.expires_in || null,
    expires_at: session.expires_at || null,
    user: { email: authUser.email || email, name },
    company: brand,
    role: joined.role,
    firstTime: joined.joined,
  });
}

const MS_SIGN_IN_REFUSALS = {
  microsoft_not_configured: { status: 503, error: 'Signing in with Microsoft isn’t set up for your organization yet. Use the emailed code.' },
  bad_redirect: { status: 400, error: 'Start signing in from the app.' },
  microsoft_expired: { status: 400, error: 'That sign-in took too long or was already used. Try again.' },
  microsoft_failed: { status: 502, error: 'Microsoft didn’t finish the sign-in. Try again, or use the emailed code.' },
  microsoft_personal: { status: 403, error: 'That’s a personal Microsoft account. Sign in with your work or school account.' },
  microsoft_other_org: { status: 403, error: 'That Microsoft account belongs to another organization. Sign in with your work account, or use the emailed code.' },
  microsoft_no_address: { status: 403, error: 'Your Microsoft account didn’t say which email address is yours. Sign in with the emailed code instead.' },
};
function refuseMicrosoft(res, reason) {
  const r = MS_SIGN_IN_REFUSALS[reason];
  if (!r) return refuse(res, reason);
  return res.status(r.status).json({ error: r.error, code: reason });
}

router.post('/sign-in/microsoft/start', async (req, res) => {
  try {
    const b = req.body || {};
    if (await limited(res, 'ent-ms-start-ip', req.ip, 30, 15 * 60)) return;
    if (!companyAuth.adminReady()) return refuseMicrosoft(res, 'microsoft_not_configured');
    if (!microsoftSignIn.isRedirect(b.redirectUri)) return refuseMicrosoft(res, 'bad_redirect');
    const brand = await companies.getBrand(String(b.companyId || ''));
    if (!brand) return refuse(res, 'company_missing');
    const app = await companyMicrosoftApp.readApp(brand.id);
    if (!app || !app.usable) return refuseMicrosoft(res, 'microsoft_not_configured');
    const s = microsoftSignIn.newSecrets();
    const state = await generateState(null, 'microsoft-signin',
      { companyId: brand.id, clientId: app.clientId, codeVerifier: s.codeVerifier, nonce: s.nonce, redirectUri: b.redirectUri },
      { ttlSeconds: microsoftSignIn.STATE_TTL_S });
    res.json({
      url: microsoftSignIn.authorizeUrl({ app, state, nonce: s.nonce, codeChallenge: s.codeChallenge, redirectUri: b.redirectUri, loginHint: b.loginHint }),
      state,
    });
  } catch (e) { sendError(res, e, 'sign-in/microsoft/start'); }
});

router.post('/sign-in/microsoft/complete', async (req, res) => {
  try {
    const b = req.body || {};
    if (await limited(res, 'ent-ms-complete-ip', req.ip, 60, 15 * 60)) return;
    const raw = typeof b.state === 'string' && /^[0-9a-f]{48}$/.test(b.state) ? b.state : null;
    const entry = raw ? await consumeState(raw).catch(() => null) : null;
    if (!entry || entry.provider !== 'microsoft-signin' || entry.companyId !== String(b.companyId || '')) return refuseMicrosoft(res, 'microsoft_expired');
    const app = await companyMicrosoftApp.readApp(entry.companyId);
    if (!app || !app.usable || app.clientId !== entry.clientId) return refuseMicrosoft(res, 'microsoft_not_configured');
    const ex = await microsoftSignIn.exchangeCode({ app, code: b.code, codeVerifier: entry.codeVerifier, redirectUri: entry.redirectUri });
    if (!ex.ok) {
      const st = companyMicrosoftApp.appStatusOf(ex.detail);
      if (st) await companyMicrosoftApp.markStatus(entry.companyId, st).catch(() => {});
    }
    const who = ex.ok
      ? await microsoftSignIn.readIdToken(ex.idToken, { clientId: app.clientId, tenantId: app.tenantId, nonce: entry.nonce })
      : ex;
    if (!who.ok) {
      logger.warn('enterprise', `Microsoft sign-in to ${entry.companyId} refused: ${who.reason}${who.detail ? ` (${who.detail})` : ''}`);
      return refuseMicrosoft(res, who.reason);
    }
    if (!who.addresses.length) return refuseMicrosoft(res, 'microsoft_no_address');
    const pick = await microsoftSignIn.pickAddress(entry.companyId, who.addresses, companies.signInEligibility);
    if (!pick.ok) {
      logger.info('enterprise', `Microsoft sign-in to ${entry.companyId}: ${pick.reason} (${who.addresses.length} address(es) from tenant ${who.tenantId})`);
      if (pick.reason === 'not_invited') {
        const a = who.addresses[0];
        return res.status(403).json({ error: `${a} isn’t invited. Use the email your invitation went to, or ask your admin to invite ${a}.`, code: 'not_invited', email: a });
      }
      return refuseMicrosoft(res, pick.reason);
    }
    await finishSignIn(res, entry.companyId, pick.email, { name: who.name, via: 'Microsoft' });
  } catch (e) {
    if (e && e.code && SIGN_IN_REFUSALS[e.code]) return refuse(res, e.code);
    sendError(res, e, 'sign-in/microsoft/complete');
  }
});


router.get('/me', authenticate.allowInactiveLicense, authenticate, async (req, res) => {
  try {
    if (!req.company) return res.json({ company: null });
    const [brand, full] = await Promise.all([
      companies.getBrand(req.company.id),
      companies.getCompany(req.company.id),
    ]);
    const st = licenseState(full ? { status: full.status, seats: full.seats, starts_at: full.startsAt, ends_at: full.endsAt } : null);
    const out = {
      company: brand,
      role: req.company.role,
      email: req.user.email || null,
      license: { ok: st.ok, reason: st.reason },
      policies: await companyPolicies.forCompany(req.company.id).catch((e) => {
        logger.warn('enterprise', `me: policies unreadable: ${e && e.message}`);
        return null;
      }),
      features: await companyFeatures.current(req.company.id).catch((e) => {
        logger.warn('enterprise', `me: features unreadable: ${e && e.message}`);
        return null;
      }),
    };
    if (req.company.role === 'admin' && full) {
      const people = await companies.getPeople(full.id);
      out.seats = { total: full.seats, members: people.members.length, invited: people.invites.length };
      out.domainJoin = full.domainJoin;
      out.emailDomains = full.emailDomains;
      out.licenseEndsAt = full.endsAt;
    }
    res.json(out);
  } catch (e) { sendError(res, e, 'me'); }
});


function requireAdmin(req, res, next) {
  if (!req.company) return res.status(403).json({ error: "You're not part of an organization.", code: 'not_a_member' });
  if (req.company.role !== 'admin') return res.status(403).json({ error: 'Only an admin can do that.', code: 'not_admin' });
  next();
}

async function emailInvite(company, invite, inviterName) {
  const downloads = company.downloadUrl ? null : await availableDownloads(company.id).catch(() => null);
  const m = inviteEmail({ company, to: invite.email, role: invite.role, inviterName, apiBase: apiBase(), downloads });
  const sent = await sendMail(m);
  if (sent.ok) await companies.markInviteSent(invite.id);
  return sent;
}

router.get('/people', authenticate, requireAdmin, async (req, res) => {
  try {
    res.json(await companies.getPeople(req.company.id));
  } catch (e) { sendError(res, e, 'people'); }
});

router.post('/invites', authenticate, requireAdmin, async (req, res) => {
  try {
    if (await limited(res, 'ent-invite', req.company.id, 200, 24 * 60 * 60)) return;
    const role = (req.body && req.body.role) || 'member';
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const result = await companies.createInvites(req.company.id, req.body && req.body.emails, role, userId);
    const company = await companies.getCompany(req.company.id);
    const sent = [];
    for (const inv of result.invited) {
      const s = await emailInvite(company, inv, req.user.name || null);
      sent.push({ email: inv.email, sent: !!s.ok });
    }
    if (sent.length) audit(req, 'invite.send', `Invited ${emailList(sent.map((x) => x.email))} as ${role === 'admin' ? (sent.length > 1 ? 'admins' : 'an admin') : (sent.length > 1 ? 'members' : 'a member')}`, { count: sent.length });
    res.json({ invited: sent, skipped: result.skipped });
  } catch (e) { sendError(res, e, 'invites'); }
});

router.post('/invites/:id/resend', authenticate, requireAdmin, async (req, res) => {
  try {
    if (await limited(res, 'ent-resend', req.params.id, 5, 24 * 60 * 60)) return;
    const inv = await companies.getOpenInvite(req.company.id, req.params.id);
    if (!inv) return res.status(404).json({ error: 'No such invitation.', code: 'not_found' });
    const company = await companies.getCompany(req.company.id);
    const s = await emailInvite(company, inv, req.user.name || null);
    if (!s.ok) return res.status(502).json({ error: "We couldn't send it. Try again in a minute.", code: 'mail_failed' });
    audit(req, 'invite.resend', `Sent the invitation to ${inv.email} again`);
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'invites/resend'); }
});

router.delete('/invites/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    let email = null;
    try { const inv = await companies.getOpenInvite(req.company.id, req.params.id); email = inv && inv.email; } catch { }
    await companies.revokeInvite(req.company.id, req.params.id);
    audit(req, 'invite.revoke', email ? `Cancelled the invitation to ${email}` : 'Cancelled an invitation');
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'invites/delete'); }
});

router.patch('/members/:userId', authenticate, requireAdmin, async (req, res) => {
  try {
    await companies.setRole(req.company.id, req.params.userId, req.body && req.body.role);
    const who = await personName(req.company.id, req.params.userId);
    audit(req, 'member.role', `Made ${who} ${req.body && req.body.role === 'admin' ? 'an admin' : 'a member'}`);
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'members/role'); }
});

router.delete('/members/:userId', authenticate, requireAdmin, async (req, res) => {
  try {
    const who = await personName(req.company.id, req.params.userId);
    await companies.removeMember(req.company.id, req.params.userId);
    audit(req, 'member.remove', `Removed ${who}`);
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'members/remove'); }
});

router.patch('/company', authenticate, requireAdmin, async (req, res) => {
  try {
    const patch = {};
    if (req.body && typeof req.body.domainJoin === 'boolean') patch.domainJoin = req.body.domainJoin;
    const c = await companies.updateCompany(req.company.id, patch);
    if (patch.domainJoin !== undefined) {
      const domains = (c.emailDomains || []).map((d) => `@${d}`).join(' or ');
      audit(req, 'company.domain_join', patch.domainJoin ? `Let anyone with ${domains ? `an ${domains}` : "the organization's"} email join` : 'Turned off joining by email domain');
    }
    res.json({ domainJoin: c.domainJoin });
  } catch (e) { sendError(res, e, 'company'); }
});

const companyAiKey = require('../companyAiKey');
const { checkKey } = require('../llmKeyCheck');
const KEY_STATUS_WORD = { ok: 'working', invalid: 'rejected', no_credit: 'out of credit' };
async function keyBefore(companyId, provider = null) {
  try { return await companyAiKey.getKey(companyId, provider); } catch { return null; }
}
const keyName = (k) => (k && (k.label || k.provider)) || 'AI';

router.get('/ai-key', authenticate, requireAdmin, async (req, res) => {
  try {
    res.json({ aiKey: await companyAiKey.view(req.company.id) });
  } catch (e) { sendError(res, e, 'ai-key'); }
});

router.put('/ai-key', authenticate, requireAdmin, async (req, res) => {
  const apiKey = req.body && req.body.apiKey;
  if (req.body) delete req.body.apiKey;
  const b = req.body || {};
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const aiKey = await companyAiKey.setChecked(req.company.id,
      { provider: b.provider, apiKey, workspaceId: b.workspaceId, acknowledgeTraining: b.acknowledgeTraining === true },
      { setBy: userId, checkKey, hit });
    if (aiKey) audit(req, 'ai_key.set', `Saved the ${keyName(aiKey)} key ${aiKey.hint || ''}`.trim(), { provider: aiKey.provider });
    res.json({ aiKey });
  } catch (e) { sendError(res, e, 'ai-key/set'); }
});

router.post('/ai-key/check', authenticate, requireAdmin, async (req, res) => {
  try {
    const aiKey = await companyAiKey.recheck(req.company.id, { checkKey, hit });
    if (aiKey) audit(req, 'ai_key.check', `Checked the ${keyName(aiKey)} key: ${KEY_STATUS_WORD[aiKey.status] || aiKey.status}`, { provider: aiKey.provider });
    res.json({ aiKey });
  } catch (e) { sendError(res, e, 'ai-key/check'); }
});

router.delete('/ai-key', authenticate, requireAdmin, async (req, res) => {
  try {
    const was = await keyBefore(req.company.id);
    await companyAiKey.remove(req.company.id);
    if (was) audit(req, 'ai_key.remove', `Removed the ${keyName(was)} key ${was.hint || ''}`.trim(), { provider: was.provider });
    res.json({ aiKey: await companyAiKey.view(req.company.id) });
  } catch (e) { sendError(res, e, 'ai-key/remove'); }
});

const companyModels = require('../companyModels');
const companyBudget = require('../companyBudget');

async function aiView(companyId) {
  const { keys, spend } = await companyAiKey.viewAll(companyId);
  const present = new Set(keys.map((k) => k.provider));
  const settings = await companyModels.getSettings(companyId);
  return {
    keys,
    spend,
    models: { ...settings, tasks: companyModels.TASKS, choices: companyModels.choicesFor(present), autoUses: companyModels.autoUses(present) },
    budget: await companyBudget.get(companyId, spend ? { spend } : {}),
  };
}

function aiProvider(req, res) {
  const p = String(req.params.provider || '');
  if (companyModels.PROVIDERS.includes(p)) return p;
  res.status(404).json({ error: 'Pick OpenRouter, Anthropic or OpenAI.', code: 'unknown_provider' });
  return null;
}

router.get('/ai', authenticate, requireAdmin, async (req, res) => {
  try { res.json(await aiView(req.company.id)); } catch (e) { sendError(res, e, 'ai'); }
});

router.put('/ai-keys/:provider', authenticate, requireAdmin, async (req, res) => {
  const apiKey = req.body && req.body.apiKey;
  if (req.body) delete req.body.apiKey;
  const provider = aiProvider(req, res); if (!provider) return;
  const b = req.body || {};
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const had = await keyBefore(req.company.id, provider);
    const saved = await companyAiKey.setChecked(req.company.id,
      { provider, apiKey, workspaceId: b.workspaceId, acknowledgeTraining: b.acknowledgeTraining === true },
      { setBy: userId, checkKey, hit });
    if (saved) audit(req, had ? 'ai_key.replace' : 'ai_key.add', had ? `Replaced the ${keyName(saved)} key: now ${saved.hint || ''}`.trim() : `Added the ${keyName(saved)} key ${saved.hint || ''}`.trim(), { provider });
    res.json(await aiView(req.company.id));
  } catch (e) { sendError(res, e, 'ai-keys/set'); }
});

router.post('/ai-keys/:provider/check', authenticate, requireAdmin, async (req, res) => {
  const provider = aiProvider(req, res); if (!provider) return;
  try {
    const checked = await companyAiKey.recheck(req.company.id, { provider, checkKey, hit });
    if (checked) audit(req, 'ai_key.check', `Checked the ${keyName(checked)} key: ${KEY_STATUS_WORD[checked.status] || checked.status}`, { provider });
    res.json(await aiView(req.company.id));
  } catch (e) { sendError(res, e, 'ai-keys/check'); }
});

router.delete('/ai-keys/:provider', authenticate, requireAdmin, async (req, res) => {
  const provider = aiProvider(req, res); if (!provider) return;
  try {
    const was = await keyBefore(req.company.id, provider);
    await companyAiKey.remove(req.company.id, provider);
    if (was) audit(req, 'ai_key.remove', `Removed the ${keyName(was)} key ${was.hint || ''}`.trim(), { provider });
    res.json(await aiView(req.company.id));
  } catch (e) { sendError(res, e, 'ai-keys/remove'); }
});

router.put('/ai-models', authenticate, requireAdmin, async (req, res) => {
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const present = await companyAiKey.providersOf(req.company.id);
    const saved = await companyModels.setModels(req.company.id, req.body, { present, by: userId });
    logger.info('enterprise', `models for ${req.company.id}: ${saved.mode}${saved.mode === 'per_task' ? ` ${companyModels.TASKS.map((t) => `${t}=${saved[t]}`).join(' ')}` : ''}`);
    const label = (id) => { const c = companyModels.CHOICES.find((x) => x.id === id); return c ? companyModels.labelFor(c.model) : id; };
    audit(req, 'models.set', saved.mode === 'per_task'
      ? `Models per task: ${companyModels.TASKS.map((t) => `${companyModels.TASK_LABELS[t]} ${label(saved[t])}`).join('; ')}`
      : 'Models: Automatic', { mode: saved.mode });
    res.json(await aiView(req.company.id));
  } catch (e) { sendError(res, e, 'ai-models'); }
});

router.put('/ai-budget', authenticate, requireAdmin, async (req, res) => {
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const saved = await companyBudget.set(req.company.id, req.body, { by: userId });
    logger.info('enterprise', `budget for ${req.company.id}: ${saved.limitUsd == null ? 'none' : `$${saved.limitUsd}, warn at ${saved.warnPct}%`}`);
    audit(req, 'budget.set', saved.limitUsd == null
      ? 'Removed the monthly budget'
      : `Monthly budget: $${Number(saved.limitUsd).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, admins emailed ${saved.warnPct >= 100 ? 'only at the limit' : `at ${saved.warnPct}% and at the limit`}`);
    res.json(await aiView(req.company.id));
  } catch (e) { sendError(res, e, 'ai-budget'); }
});

const companyMcp = require('../companyMcp');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireMember(req, res, next) {
  if (!req.company) return res.status(403).json({ error: "You're not part of an organization.", code: 'not_a_member' });
  next();
}
function serverId(req, res) {
  const id = String(req.params.id || '');
  if (UUID_RE.test(id)) return id;
  res.status(404).json({ error: 'That data source is gone.', code: 'not_found' });
  return null;
}
async function sourceName(companyId, id) {
  try {
    const { rows } = await pool.query('SELECT name FROM company_mcp_servers WHERE company_id = $1 AND id = $2', [companyId, id]);
    return (rows[0] && rows[0].name) || 'a data source';
  } catch { return 'a data source'; }
}

async function clientName(companyId) {
  const b = await companies.getBrand(companyId).catch(() => null);
  return (b && b.name) || 'Assistant';
}

router.get('/mcp-servers', authenticate, requireMember, async (req, res) => {
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const admin = req.company.role === 'admin';
    res.json({ servers: await companyMcp.list(req.company.id, userId, { admin }), admin });
  } catch (e) { sendError(res, e, 'mcp-servers'); }
});

router.post('/mcp-servers', authenticate, requireAdmin, async (req, res) => {
  try {
    if (await limited(res, 'ent-mcp-add', req.company.id, 30, 60 * 60)) return;
    const b = req.body || {};
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const out = await companyMcp.add(req.company.id, userId,
      { name: b.name, serverUrl: b.serverUrl, description: b.description, signIn: b.signIn },
      { redirectUri: b.redirectUri, clientName: await clientName(req.company.id) });
    audit(req, 'source.add', `Added the data source ${String(b.name || '').trim().slice(0, 80) || 'without a name'}`);
    res.json(out);
  } catch (e) { sendError(res, e, 'mcp-servers/add'); }
});

router.post('/mcp-servers/:id/sign-in', authenticate, requireMember, async (req, res) => {
  const id = serverId(req, res); if (!id) return;
  try {
    if (await limited(res, 'ent-mcp-sign-in', req.user.sub, 30, 60 * 60)) return;
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    res.json(await companyMcp.startSignIn(req.company.id, userId, id, {
      admin: req.company.role === 'admin', redirectUri: (req.body || {}).redirectUri, clientName: await clientName(req.company.id),
    }));
  } catch (e) { sendError(res, e, 'mcp-servers/sign-in'); }
});

router.post('/mcp-servers/:id/complete', authenticate, requireMember, async (req, res) => {
  const id = serverId(req, res); if (!id) return;
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const b = req.body || {};
    res.json(await companyMcp.complete(req.company.id, userId, id, { state: b.state, code: b.code }));
  } catch (e) { sendError(res, e, 'mcp-servers/complete'); }
});

router.patch('/mcp-servers/:id', authenticate, requireAdmin, async (req, res) => {
  const id = serverId(req, res); if (!id) return;
  try {
    const b = req.body || {};
    if (b.name !== undefined || b.description !== undefined) await companyMcp.update(req.company.id, id, { name: b.name, description: b.description });
    if (b.enabledTools !== undefined) await companyMcp.setTools(req.company.id, id, b.enabledTools);
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const list = await companyMcp.list(req.company.id, userId, { admin: true });
    const server = list.find((x) => x.id === id) || null;
    if (server) {
      const on = (server.tools || []).filter((t) => t.on).length;
      audit(req, 'source.update', b.enabledTools !== undefined
        ? `Changed the tools of ${server.name}: ${on} of ${(server.tools || []).length} on`
        : `Changed the name or description of ${server.name}`);
    }
    res.json({ server });
  } catch (e) { sendError(res, e, 'mcp-servers/update'); }
});

router.post('/mcp-servers/:id/tools/refresh', authenticate, requireAdmin, async (req, res) => {
  const id = serverId(req, res); if (!id) return;
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const toolCount = await companyMcp.refreshTools(req.company.id, id, userId);
    audit(req, 'source.refresh', `Refreshed the tools of ${await sourceName(req.company.id, id)}: ${toolCount} found`);
    res.json({ toolCount });
  } catch (e) { sendError(res, e, 'mcp-servers/refresh'); }
});

router.delete('/mcp-servers/:id', authenticate, requireAdmin, async (req, res) => {
  const id = serverId(req, res); if (!id) return;
  try {
    const name = await sourceName(req.company.id, id);
    await companyMcp.remove(req.company.id, id);
    audit(req, 'source.remove', `Removed the data source ${name}`);
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'mcp-servers/remove'); }
});

router.delete('/mcp-servers/:id/connection', authenticate, requireMember, async (req, res) => {
  const id = serverId(req, res); if (!id) return;
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    await companyMcp.disconnect(req.company.id, id, userId);
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'mcp-servers/disconnect'); }
});

const companyPrompts = require('../companyPrompts');

function promptId(req, res) {
  const id = String(req.params.id || '');
  if (UUID_RE.test(id)) return id;
  res.status(404).json({ error: 'That prompt is gone.', code: 'not_found' });
  return null;
}

const promptsOn = companyFeatures.requireFeature('promptLibrary');

router.get('/prompts', authenticate, requireMember,
  companyFeatures.requireFeature('promptLibrary', { whenOff: (_req, res) => res.json({ prompts: [], off: true }) }),
  async (req, res) => {
    try {
      res.json({ prompts: await companyPrompts.listForUser(req.company.id) });
    } catch (e) { sendError(res, e, 'prompts'); }
  });

router.get('/prompts/manage', authenticate, requireAdmin, promptsOn, async (req, res) => {
  try {
    res.json({ prompts: await companyPrompts.listAll(req.company.id) });
  } catch (e) { sendError(res, e, 'prompts/manage'); }
});

router.post('/prompts', authenticate, requireAdmin, promptsOn, async (req, res) => {
  try {
    if (await limited(res, 'ent-prompt-add', req.company.id, 60, 60 * 60)) return;
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const prompt = await companyPrompts.add(req.company.id, userId, req.body);
    audit(req, 'prompt.add', `Added the prompt ${prompt.title}`, { promptId: prompt.id });
    res.json({ prompt });
  } catch (e) { sendError(res, e, 'prompts/add'); }
});

router.put('/prompts/order', authenticate, requireAdmin, promptsOn, async (req, res) => {
  try {
    const prompts = await companyPrompts.reorder(req.company.id, (req.body || {}).ids);
    audit(req, 'prompt.order', 'Changed the order of the prompts');
    res.json({ prompts });
  } catch (e) { sendError(res, e, 'prompts/order'); }
});

router.patch('/prompts/:id', authenticate, requireAdmin, promptsOn, async (req, res) => {
  const id = promptId(req, res); if (!id) return;
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const prompt = await companyPrompts.update(req.company.id, id, userId, req.body);
    audit(req, 'prompt.update', `Changed the prompt ${prompt.title}`, { promptId: prompt.id });
    res.json({ prompt });
  } catch (e) { sendError(res, e, 'prompts/update'); }
});

router.delete('/prompts/:id', authenticate, requireAdmin, promptsOn, async (req, res) => {
  const id = promptId(req, res); if (!id) return;
  try {
    const { title } = await companyPrompts.remove(req.company.id, id);
    audit(req, 'prompt.remove', `Removed the prompt ${title}`, { promptId: id });
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'prompts/remove'); }
});

const companyBrandKit = require('../companyBrandKit');

const brandLogoBody = (req, res, next) => express.raw({ type: () => true, limit: companyBrandKit.LOGO_MAX_BYTES + 1 })(req, res, (e) => {
  if (e && e.type === 'entity.too.large') return res.status(413).json({ error: 'The logo can be up to 1 MB.', code: 'logo_large' });
  return e ? sendError(res, e, 'brand-kit/logo') : next();
});

router.get('/brand-kit', authenticate, requireAdmin, async (req, res) => {
  try {
    res.json({ brandKit: await companyBrandKit.get(req.company.id), fonts: companyBrandKit.FONT_NAMES });
  } catch (e) { sendError(res, e, 'brand-kit'); }
});

router.put('/brand-kit', authenticate, requireAdmin, async (req, res) => {
  try {
    if (await limited(res, 'ent-brand-kit', req.company.id, 60, 60 * 60)) return;
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const brandKit = await companyBrandKit.set(req.company.id, req.body, { by: userId });
    audit(req, 'brand_kit.set', `Changed the brand kit for files (${companyBrandKit.summary(brandKit)})`, { fields: Object.keys(req.body || {}) });
    res.json({ brandKit });
  } catch (e) { sendError(res, e, 'brand-kit/set'); }
});

router.put('/brand-kit/logo', authenticate, requireAdmin, brandLogoBody, async (req, res) => {
  try {
    if (await limited(res, 'ent-brand-kit', req.company.id, 60, 60 * 60)) return;
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const brandKit = await companyBrandKit.setLogo(req.company.id, Buffer.isBuffer(req.body) ? req.body : null, { by: userId });
    audit(req, 'brand_kit.logo', 'Set the brand kit logo for files', { hash: brandKit.logo.hash });
    res.json({ brandKit });
  } catch (e) { sendError(res, e, 'brand-kit/logo'); }
});

router.delete('/brand-kit', authenticate, requireAdmin, async (req, res) => {
  try {
    await companyBrandKit.remove(req.company.id);
    audit(req, 'brand_kit.remove', 'Removed the brand kit for files');
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'brand-kit/remove'); }
});

router.use('/skills', authenticate, require('./skills').companyRoutes({ upsertUser, limited }));
router.use('/skill-proposals', authenticate, require('./skillProposals').companyRoutes({ upsertUser, limited }));

const POLICY_TITLES = { screenContext: 'Screen context', magicDot: 'MagicDot', runningApps: 'Open apps and tabs in the + menu' };
const POLICY_WORDS = { 'on-locked': 'On for everyone', on: 'On, each person can turn it off', off: 'Off, each person can turn it on', 'off-locked': 'Off for everyone' };
router.get('/policies', authenticate, requireMember, async (req, res) => {
  try {
    const admin = req.company.role === 'admin';
    const [policies, features] = await Promise.all([
      admin ? companyPolicies.forAdmin(req.company.id) : companyPolicies.forCompany(req.company.id),
      companyFeatures.current(req.company.id).catch(() => null),
    ]);
    res.json({ policies, features, featuresSetBy: 'provider', admin });
  } catch (e) { sendError(res, e, 'policies'); }
});

router.put('/policies', authenticate, requireAdmin, async (req, res) => {
  try {
    if (await limited(res, 'ent-policies', req.company.id, 60, 60 * 60)) return;
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const before = await companyPolicies.forAdmin(req.company.id).catch(() => null);
    const policies = await companyPolicies.set(req.company.id, req.body, { by: userId });
    for (const k of companyPolicies.KEYS) {
      const was = before && before[k] && before[k].choice;
      const now = policies[k] && policies[k].choice;
      if (now && was !== now) audit(req, 'policy.set', `${POLICY_TITLES[k] || k}: ${POLICY_WORDS[now] || now}${was ? ` (was ${(POLICY_WORDS[was] || was).toLowerCase()})` : ''}`, { key: k, choice: now });
    }
    logger.info('enterprise', `policies changed for ${req.company.id}: ${JSON.stringify(Object.fromEntries(companyPolicies.KEYS.map((k) => [k, policies[k].choice])))}`);
    res.json({ policies });
  } catch (e) { sendError(res, e, 'policies/set'); }
});


router.get('/microsoft', authenticate, requireMember, async (req, res) => {
  try {
    const admin = req.company.role === 'admin';
    if (!admin) return res.json({ admin: false, ready: await companyMicrosoftApp.ready(req.company.id) });
    const v = await companyMicrosoftApp.getApp(req.company.id);
    res.json({
      ...v, admin: true, ready: !!(v.app && v.app.ready),
      guide: companyMicrosoftApp.itGuide({ companyName: req.company.name, redirectUri: v.redirectUri, permissions: v.permissions }),
    });
  } catch (e) { sendError(res, e, 'microsoft'); }
});

const MS_CHANGES = {
  set_up: 'Set up Microsoft 365 with the organization’s own app',
  app: 'Changed the Microsoft 365 app',
  secret: 'Replaced the Microsoft 365 client secret',
  checked: 'Checked the Microsoft 365 app with Microsoft',
};

router.put('/microsoft', authenticate, requireAdmin, async (req, res) => {
  try {
    if (await limited(res, 'ent-ms-app', req.company.id, 10, 10 * 60)) return;
    const b = req.body || {};
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const r = await companyMicrosoftApp.saveApp(req.company.id,
      { clientId: b.clientId, tenantId: b.tenantId, secret: b.secret }, { setBy: userId });
    const n = r.signedOut;
    companyAudit.record({ companyId: req.company.id, sub: req.user.sub, action: `microsoft.${r.changed}`,
      summary: `${MS_CHANGES[r.changed] || 'Saved the Microsoft 365 app'}${n ? ` (${n} ${n === 1 ? 'person' : 'people'} must connect again)` : ''}` }).catch(() => {});
    res.json({
      ...r, admin: true, ready: !!(r.app && r.app.ready),
      guide: companyMicrosoftApp.itGuide({ companyName: req.company.name, redirectUri: r.redirectUri, permissions: r.permissions }),
    });
  } catch (e) { sendError(res, e, 'microsoft/save'); }
});

router.delete('/microsoft', authenticate, requireAdmin, async (req, res) => {
  try {
    const r = await companyMicrosoftApp.removeApp(req.company.id);
    if (r.removed) {
      const n = r.signedOut;
      companyAudit.record({ companyId: req.company.id, sub: req.user.sub, action: 'microsoft.remove',
        summary: `Removed Microsoft 365${n ? ` (${n} ${n === 1 ? 'person was' : 'people were'} signed out of it)` : ''}` }).catch(() => {});
    }
    res.json({ ok: true, ...r });
  } catch (e) { sendError(res, e, 'microsoft/remove'); }
});

const companyActivity = require('../companyActivity');
const { latestVersion } = require('../companyDownloads');

function activityOpts(req) {
  const q = req.query || {};
  return { range: companyActivity.cleanRange(String(q.range || 'month')), tz: companyActivity.cleanTz(q.tz) };
}

router.get('/activity', authenticate, requireAdmin, async (req, res) => {
  try {
    const latest = await latestVersion(req.company.id).catch(() => null);
    res.json(await companyActivity.overview(req.company.id, { ...activityOpts(req), latestVersion: latest }));
  } catch (e) { sendError(res, e, 'activity'); }
});

router.get('/activity/people', authenticate, requireAdmin, async (req, res) => {
  try {
    const latest = await latestVersion(req.company.id).catch(() => null);
    res.json(await companyActivity.people(req.company.id, { ...activityOpts(req), latestVersion: latest }));
  } catch (e) { sendError(res, e, 'activity/people'); }
});

function requestFilters(req) {
  const q = req.query || {};
  const one = (v) => (Array.isArray(v) ? v[0] : v);
  return {
    ...activityOpts(req),
    status: ['error', 'problems'].includes(one(q.status)) ? one(q.status) : 'all',
    feature: one(q.feature) || null, model: one(q.model) || null, userId: one(q.user) || null,
    q: one(q.q) ? String(one(q.q)).slice(0, 80) : null, before: one(q.before) || null,
  };
}

router.get('/activity/requests', authenticate, requireAdmin, async (req, res) => {
  try {
    res.json(await companyActivity.requests(req.company.id, requestFilters(req)));
  } catch (e) { sendError(res, e, 'activity/requests'); }
});

router.get('/activity/changes', authenticate, requireAdmin, async (req, res) => {
  try {
    const o = activityOpts(req);
    const b = await companyActivity.bounds(o.range, o.tz);
    res.json({ range: b.range, tz: b.tz, ...(await companyAudit.list(req.company.id, { before: (req.query || {}).before || null, from: b.from })) });
  } catch (e) { sendError(res, e, 'activity/changes'); }
});

router.get('/activity/export', authenticate, requireAdmin, async (req, res) => {
  try {
    if (await limited(res, 'ent-activity-export', req.company.id, 60, 60 * 60)) return;
    const kind = (req.query || {}).kind === 'people' ? 'people' : 'requests';
    const f = requestFilters(req);
    const body = kind === 'people'
      ? await companyActivity.peopleCsv(req.company.id, { ...f, latestVersion: await latestVersion(req.company.id).catch(() => null) })
      : await companyActivity.requestsCsv(req.company.id, f);
    const day = new Date().toISOString().slice(0, 10);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="activity-${kind}-${f.range}-${day}.csv"`);
    res.set('Cache-Control', 'no-store');
    audit(req, 'activity.export', `Exported the ${kind === 'people' ? 'people' : 'request log'} (${{ today: 'today', '7d': 'last 7 days', month: 'this month', '90d': 'last 90 days' }[f.range]}) as CSV`);
    res.send(`\uFEFF${body}`);
  } catch (e) { sendError(res, e, 'activity/export'); }
});

module.exports = router;
module.exports.SIGN_IN_REFUSALS = SIGN_IN_REFUSALS;
