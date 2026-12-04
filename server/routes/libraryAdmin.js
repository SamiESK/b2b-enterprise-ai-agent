'use strict';

const express = require('express');
const logger = require('../logger');
const companies = require('../companies');
const companyFeatures = require('../companyFeatures');
const store = require('../library/store');
const { librarySettings } = require('../library/settings');

const router = express.Router({ mergeParams: true });

function fail(res, e, where) {
  if (e && e.status && e.code) return res.status(e.status).json({ error: e.message, code: e.code });
  if (e && e.type === 'entity.too.large') return res.status(413).json({ error: 'The file is too large for the library.', code: 'too_large' });
  logger.warn('library', `${where}: ${e && e.message}`);
  return res.status(500).json({ error: 'The library could not do that.', code: 'library_failed' });
}

function _header(req, name) {
  const v = req.get(name);
  if (!v) return '';
  try { return decodeURIComponent(v); } catch { return v; }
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
    const documents = await store.listDocuments(company.id);
    res.json({ on: await companyFeatures.isOn(company.id, 'library'), count: documents.length, totalBytes: await store.totalBytes(company.id), documents });
  } catch (e) { fail(res, e, 'list'); }
});

const raw = (req, res, next) => express.raw({ type: () => true, limit: librarySettings().maxFileBytes + 1 })(req, res, (e) => (e ? fail(res, e, 'upload') : next()));

router.post('/documents', raw, async (req, res) => {
  try {
    const company = await _company(req, res);
    if (!company) return;
    if (!(await companyFeatures.isOn(company.id, 'library'))) {
      return res.status(409).json({ error: 'The company library is off for this company: turn it on first (qm-onprem feature library on).', code: 'feature_off' });
    }
    const r = await store.addDocument({
      companyId: company.id,
      buffer: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
      filename: _header(req, 'x-file-name'),
      title: _header(req, 'x-title'),
      mime: req.get('content-type') && !/octet-stream/i.test(req.get('content-type')) ? req.get('content-type') : null,
    });
    if (!r.duplicate || r.requeued) require('../library/indexer').kick();
    logger.info('library', `company ${company.id}: ${r.requeued ? 'queued again' : r.duplicate ? 'already had' : 'added'} document ${r.document.id}`);
    res.status(r.duplicate ? 200 : 201).json(r);
  } catch (e) { fail(res, e, 'add'); }
});

router.post('/retry', async (req, res) => {
  try {
    const company = await _company(req, res);
    if (!company) return;
    if (!(await companyFeatures.isOn(company.id, 'library'))) {
      return res.status(409).json({ error: 'The company library is off for this company: turn it on first (qm-onprem feature library on).', code: 'feature_off' });
    }
    const ids = await store.retryFailed(company.id);
    if (ids.length) require('../library/indexer').kick();
    logger.info('library', `company ${company.id}: ${ids.length} document(s) queued again`);
    res.json({ requeued: ids.length, ids });
  } catch (e) { fail(res, e, 'retry'); }
});

router.delete('/documents/:docId', async (req, res) => {
  try {
    const company = await _company(req, res);
    if (!company) return;
    const r = await store.removeDocument(company.id, req.params.docId);
    if (!r) return res.status(404).json({ error: 'No such document in this library.', code: 'not_found' });
    res.json({ removed: r });
  } catch (e) { fail(res, e, 'remove'); }
});

module.exports = router;
