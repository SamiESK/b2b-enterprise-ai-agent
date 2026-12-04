'use strict';

const path = require('path');
const express = require('express');
const authenticate = require('../middleware/authenticate');
const page = require('../companyAdminPage');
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

api.get('/companies', async (req, res) => {
  try {
    const r = await hit('admin-page-companies', req.ip, { max: 60, windowSeconds: 15 * 60 });
    if (r && r.ok === false) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.', code: 'rate_limited' });
    res.json({ companies: await page.companiesWithPage() });
  } catch (e) { sendError(res, e, 'companies'); }
});

const admin = [authenticate, requireAdmin];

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

module.exports = { api, site, setBuild, requireAdmin, CSP };
