'use strict';

const express = require('express');
const authenticate = require('../middleware/authenticate');
const logger = require('../logger');

const EXPORT_TYPES = Object.freeze(['docx', 'pdf']);
const CONV_ID_MAX = 128;

function build(deps = {}) {
  const router = express.Router();
  const features = () => deps.features || require('../companyFeatures');
  const store = () => deps.store || require('../canvas/store');
  const D = require('../canvas/document');
  const userIdOf = deps.userIdOf || ((req) => require('../conversationSync').upsertUser(req.user.sub, req.user.email, req.user.name));
  const files = () => deps.generatedFiles || require('../generatedFiles');
  const generate = (...a) => (deps.generateFile || require('../fileGenerator').generateFile)(...a);

  router.use(deps.authenticate || authenticate);

  async function canvasOn(req) {
    if (!req.company || !req.company.id) return false;
    return features().isOn(req.company.id, 'canvas');
  }

  const send = (res, e, where) => {
    const status = (e && e.status) || 500;
    if (status >= 500) logger.warn('canvas', `${where}: ${e && e.message}`);
    res.status(status).json({
      error: status >= 500 ? 'The canvas could not be reached. Try again.' : e.message,
      code: (e && e.code) || 'canvas_failed',
      ...(e && e.latest != null ? { latest: e.latest } : {}),
      ...(e && e.limit != null ? { limit: e.limit } : {}),
    });
  };

  router.get('/status', async (req, res) => {
    try {
      const on = await canvasOn(req);
      res.json({ on, ...(on ? { limits: store().limits() } : {}) });
    } catch (e) { send(res, e, 'status'); }
  });

  const gate = async (req, res, next) => {
    try {
      if (!(await canvasOn(req))) return res.status(403).json(features().offBody('canvas'));
      const id = String(req.params.conversationId || '');
      if (!id || id.length > CONV_ID_MAX) return res.status(400).json({ error: 'No such chat.', code: 'bad_request' });
      req.canvasUser = await userIdOf(req);
      next();
    } catch (e) { send(res, e, 'gate'); }
  };

  const withDropped = (saved) => ({ ...saved, droppedNote: store().droppedNote(saved) });

  router.get('/:conversationId', gate, async (req, res) => {
    try {
      const doc = await store().latest(req.canvasUser, req.params.conversationId);
      const versions = doc ? await store().versions(req.canvasUser, req.params.conversationId) : [];
      res.json({ document: doc, versions, limits: store().limits() });
    } catch (e) { send(res, e, 'read'); }
  });

  router.get('/:conversationId/versions/:version', gate, async (req, res) => {
    try {
      const v = parseInt(req.params.version, 10);
      const doc = Number.isFinite(v) ? await store().version(req.canvasUser, req.params.conversationId, v) : null;
      if (!doc) return res.status(404).json({ error: 'That version is no longer kept.', code: 'canvas_version_gone' });
      res.json({ document: doc });
    } catch (e) { send(res, e, 'version'); }
  });

  router.post('/:conversationId', gate, async (req, res) => {
    try {
      const b = req.body || {};
      if (typeof b.content !== 'string') return res.status(400).json({ error: 'Send the document text.', code: 'bad_request' });
      const saved = await store().save({
        userId: req.canvasUser, companyId: req.company.id, conversationId: req.params.conversationId,
        content: b.content.replace(/\r\n?/g, '\n'), by: 'person', note: 'Edited by you',
        baseVersion: b.baseVersion == null ? null : Number(b.baseVersion),
      });
      res.status(201).json({ document: withDropped(saved) });
    } catch (e) { send(res, e, 'save'); }
  });

  router.post('/:conversationId/restore', gate, async (req, res) => {
    try {
      const v = parseInt((req.body || {}).version, 10);
      const old = Number.isFinite(v) ? await store().version(req.canvasUser, req.params.conversationId, v) : null;
      if (!old) return res.status(404).json({ error: 'That version is no longer kept.', code: 'canvas_version_gone' });
      const saved = await store().save({
        userId: req.canvasUser, companyId: req.company.id, conversationId: req.params.conversationId,
        content: old.content, by: 'restore', note: `Back to version ${old.version}`,
      });
      res.status(201).json({ document: withDropped(saved) });
    } catch (e) { send(res, e, 'restore'); }
  });

  router.post('/:conversationId/from-file', gate, async (req, res) => {
    try {
      const spec = (req.body || {}).spec;
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return res.status(400).json({ error: 'Send the file to open.', code: 'bad_request' });
      const kept = await files().find(req.canvasUser, spec);
      if (!kept) {
        const hours = files().KEEP_HOURS;
        return res.status(410).json({ error: `This file is no longer kept on the server (files are kept for ${hours} hours), so it cannot be opened in the canvas. Ask for the file again, then open it.`, code: 'canvas_file_expired' });
      }
      const content = D.fromSpec(spec);
      if (!content) return res.status(422).json({ error: 'This file has no text to open in the canvas.', code: 'canvas_file_empty' });
      const saved = await store().save({
        userId: req.canvasUser, companyId: req.company.id, conversationId: req.params.conversationId,
        content, by: 'file', note: `Opened from ${String(kept.filename || 'a file').slice(0, 120)}`,
      });
      res.status(201).json({ document: withDropped(saved) });
    } catch (e) { send(res, e, 'from-file'); }
  });

  router.post('/:conversationId/export', gate, async (req, res) => {
    try {
      const b = req.body || {};
      const type = String(b.type || '').toLowerCase();
      if (!EXPORT_TYPES.includes(type)) return res.status(400).json({ error: 'Pick Word or PDF.', code: 'bad_request' });
      const v = b.version == null ? null : parseInt(b.version, 10);
      const doc = v == null ? await store().latest(req.canvasUser, req.params.conversationId)
        : await store().version(req.canvasUser, req.params.conversationId, v);
      if (!doc) return res.status(404).json({ error: 'There is no document to export yet.', code: 'canvas_empty' });
      const spec = D.toSpec(doc.content, type);
      const { buffer, mime, filename } = await generate(spec, [], { companyId: req.company.id });
      files().keep(req.canvasUser, spec, { filename, mime, buffer }).catch(() => {});
      res.json({ file: { filename, mime, size: buffer.length, base64: buffer.toString('base64'), spec }, version: doc.version });
    } catch (e) { send(res, e, 'export'); }
  });

  router.delete('/:conversationId', gate, async (req, res) => {
    try {
      const n = await store().remove(req.canvasUser, req.params.conversationId);
      res.json({ removed: n });
    } catch (e) { send(res, e, 'delete'); }
  });

  return router;
}

module.exports = build();
module.exports.build = build;
module.exports.EXPORT_TYPES = EXPORT_TYPES;
