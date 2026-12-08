'use strict';

const logger = require('./logger');

function message(limit) {
  return `This message is too large to send: with its attachments it is over the server's limit of ${String(limit).toUpperCase()}. `
    + 'Attach fewer or smaller files, or send them in separate messages.';
}

function handler(limit) {
  const text = message(limit);
  return (err, req, res, next) => {
    if (!err || err.type !== 'entity.too.large') return next(err);
    logger.warn('server', `[${req.id}] ${req.method} ${req.path} → 413: body ${Number(err.length) || 0} bytes, limit ${Number(err.limit) || 0}`);
    return res.status(413).json({ error: text, code: 'too_large' });
  };
}

module.exports = { handler, message };
