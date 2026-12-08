'use strict';

const express = require('express');
const logger = require('../logger');
const companies = require('../companies');
const companyAudit = require('../companyAudit');
const settings = require('../webSearchSettings');
const { LIMITS } = require('../webSources');

const router = express.Router({ mergeParams: true });

function fail(res, e, where) {
  if (e && e.status && e.code) return res.status(e.status).json({ error: e.message, code: e.code });
  logger.warn('admin', `web-search ${where}: ${e && e.message}`);
  return res.status(500).json({ error: 'Something went wrong. Try again.', code: 'server_error' });
}

async function _company(req, res) {
  const company = await companies.getCompany(req.params.id);
  if (!company) { res.status(404).json({ error: 'No such company.', code: 'not_found' }); return null; }
  return company;
}

router.get('/', async (req, res) => {
  try {
    const company = await _company(req, res);
    if (!company) return;
    res.json({ webSearch: await settings.read(company.id), limits: LIMITS });
  } catch (e) { fail(res, e, 'read'); }
});

router.put('/', async (req, res) => {
  try {
    const company = await _company(req, res);
    if (!company) return;
    const r = await settings.set(company.id, req.body);
    if (r.changed) {
      logger.warn('admin', `web search settings changed for company ${company.id}: ${r.webSearch.blocked.length} blocked, ${r.webSearch.preferred.length} preferred, location ${r.webSearch.location ? 'set' : 'not set'}`);
      await companyAudit.record({
        companyId: company.id, sub: null, action: 'web_search.set',
        summary: `Web search settings: ${settings.summary(r.webSearch)} (by your provider)`, meta: { by: 'provider' },
      });
    }
    res.json({ webSearch: r.webSearch, changed: r.changed, limits: LIMITS });
  } catch (e) { fail(res, e, 'set'); }
});

module.exports = router;
