'use strict';

const path = require('path');
const express = require('express');
const page = require('../companyAdminPage');
const pageSession = require('../adminPageSession');
const companyAuth = require('../companyAuth');
const companies = require('../companies');
const companyGate = require('../companyGate');
const { codeEmail } = require('../companyEmails');
const { sendMail } = require('../mailer');
const { hit } = require('../rateLimit');
const logger = require('../logger');

const api = express.Router();
const site = express.Router();

const ASSETS = path.join(__dirname, '..', 'adminPage');
const FILES = Object.freeze({
  '/admin': ['index.html', 'text/html; charset=utf-8'],
  '/admin/': ['index.html', 'text/html; charset=utf-8'],
  '/admin/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/admin/app.css': ['app.css', 'text/css; charset=utf-8'],
});
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

for (const [route, [file, type]] of Object.entries(FILES)) {
  site.get(route, (_req, res) => {
    res.set({
      'Content-Type': type,
      'Content-Security-Policy': CSP,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.sendFile(path.join(ASSETS, file), (err) => { if (err && !res.headersSent) res.status(404).end(); });
  });
}

function sendError(res, e, where) {
  const status = (e && e.status) || 500;
  if (status >= 500) logger.error('admin-page', `${where}: ${e && e.message}`);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong. Try again.' : e.message, code: (e && e.code) || 'error' });
}

function requireAdmin(req, res, next) {
  if (!req.company) return res.status(403).json({ error: "This account isn't part of an organization on this server.", code: 'not_a_member' });
  if (req.company.role !== 'admin') return res.status(403).json({ error: "Only your organization's admins can use this page.", code: 'not_admin' });
  next();
}

function noStore(_req, res, next) {
  res.set('Cache-Control', 'no-store');
  next();
}

api.use(noStore);

const CODE_SCOPE = 'adminpage';
const CODE_REFUSALS = {
  no_code: 'That code has expired. Ask for a new one.',
  expired: 'That code has expired. Ask for a new one.',
  too_many_attempts: 'Too many tries. Ask for a new code.',
  wrong_code: "That code isn't right. Check the email and try again.",
};

async function limited(res, ns, id, max) {
  const r = await hit(ns, id, { max, windowSeconds: 15 * 60 });
  if (r && r.ok === false) { res.status(429).json({ error: 'Too many tries. Wait a few minutes.', code: 'rate_limited' }); return true; }
  return false;
}

function bearer(req) {
  const h = (req.get && req.get('authorization')) || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}

async function pageAuth(req, res, next) {
  try {
    const s = await pageSession.lookup(bearer(req));
    if (!s) return res.status(401).json({ error: 'Sign in to use this page.', code: 'unauthorized' });
    req.user = { sub: s.sub, email: s.email, name: null };
    if (!(await companyGate.gate(req, res, req.user))) return;
    if (req.company && req.company.id !== s.companyId) return res.status(403).json({ error: "This account isn't part of an organization on this server.", code: 'not_a_member' });
    next();
  } catch (e) { sendError(res, e, 'session'); }
}

api.get('/companies', async (req, res) => {
  try {
    if (await limited(res, 'admin-page-companies', req.ip, 60)) return;
    res.json(await page.pageCompany());
  } catch (e) { sendError(res, e, 'companies'); }
});

api.post('/sign-in/start', async (req, res) => {
  try {
    const email = companies.cleanEmail(req.body && req.body.email);
    if (!email) return res.status(400).json({ error: 'Enter your work email address.', code: 'bad_email' });
    if (await limited(res, 'admin-page-signin-ip', req.ip, 30)) return;
    if (await limited(res, 'admin-page-signin-email', email, 5)) return;
    const who = await page.adminForEmail(email);
    if (who) {
      const code = await companyAuth.issueCode(who.companyId, email, { scope: CODE_SCOPE });
      const brand = await companies.getBrand(who.companyId);
      const sent = await sendMail(codeEmail({ company: brand || { id: who.companyId, name: who.name }, to: email, code, apiBase: process.env.PUBLIC_API_URL || null }));
      if (!sent.ok) return res.status(502).json({ error: "We couldn't send the code. Try again in a minute.", code: 'mail_failed' });
    }
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'sign-in/start'); }
});

api.post('/sign-in/verify', async (req, res) => {
  try {
    const email = companies.cleanEmail(req.body && req.body.email);
    if (!email) return res.status(400).json({ error: 'Enter your work email address.', code: 'bad_email' });
    if (await limited(res, 'admin-page-verify-ip', req.ip, 60)) return;
    const who = await page.adminForEmail(email);
    const check = who
      ? await companyAuth.checkCode(who.companyId, email, req.body && req.body.code, { scope: CODE_SCOPE })
      : { ok: false, reason: 'no_code' };
    if (!check.ok) return res.status(400).json({ error: CODE_REFUSALS[check.reason] || CODE_REFUSALS.wrong_code, code: check.reason });
    const s = await pageSession.create({ companyId: who.companyId, sub: who.sub, userId: who.userId, email });
    logger.info('admin-page', `signed in: admin of ${who.companyId}`);
    res.json({ token: s.token, expires_in: s.expiresIn, email, company: { id: who.companyId, name: who.name } });
  } catch (e) { sendError(res, e, 'sign-in/verify'); }
});

api.post('/sign-out', async (req, res) => {
  try {
    await pageSession.revoke(bearer(req));
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'sign-out'); }
});

const admin = [pageAuth, requireAdmin];

api.get('/sections', ...admin, async (req, res) => {
  try {
    const s = await page.read(req.company.id);
    res.json({
      company: { id: req.company.id, name: req.company.name },
      sections: Object.fromEntries(page.NAMES.map((n) => [n, { title: page.SECTIONS[n].title, on: s[n].on }])),
    });
  } catch (e) { sendError(res, e, 'sections'); }
});

api.get('/people', ...admin, page.requireSection('people'), async (req, res) => {
  try { res.json(await page.peopleView(req.company.id, { tz: (req.query || {}).tz })); } catch (e) { sendError(res, e, 'people'); }
});

api.get('/usage', ...admin, page.requireSection('usage'), async (req, res) => {
  try {
    const q = req.query || {};
    res.json(await page.usageView(req.company.id, { range: q.range, tz: q.tz }));
  } catch (e) { sendError(res, e, 'usage'); }
});

api.get('/sources', ...admin, page.requireSection('sources'), async (req, res) => {
  try { res.json(await page.sourcesView(req.company.id)); } catch (e) { sendError(res, e, 'sources'); }
});

let _build = { commit: null, version: null };
function setBuild(b) { _build = { commit: (b && b.commit) || null, version: (b && b.version) || null }; }

api.get('/server', ...admin, page.requireSection('server'), async (req, res) => {
  try { res.json(await page.serverView(req.company.id, { build: _build })); } catch (e) { sendError(res, e, 'server'); }
});

module.exports = { api, site, setBuild, requireAdmin, pageAuth, CSP };
