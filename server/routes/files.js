'use strict';

const express      = require('express');
const authenticate = require('../middleware/authenticate');
const logger       = require('../logger');
const { upsertUser } = require('../conversationSync');

const router = express.Router();
router.use(authenticate);

router.get('/generated/:id', async (req, res, next) => {
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const file = await require('../generatedFiles').fetchOwn(userId, req.params.id);
    if (!file) return res.status(404).json({ error: 'That file is no longer kept', code: 'file_gone' });
    res.set('Cache-Control', 'private, no-store');
    res.json({ id: file.id, filename: file.filename, mime: file.mime, size: file.buffer.length, base64: file.buffer.toString('base64') });
  } catch (err) {
    logger.error('files', `GET /generated error: ${err.message}`);
    next(err);
  }
});

module.exports = router;
