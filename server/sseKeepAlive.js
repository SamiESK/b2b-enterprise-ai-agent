'use strict';

const logger = require('./logger');

function keepAlive(res, { ms = 15000 } = {}) {
  let timer = null;
  const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
  timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) { stop(); return; }
    try { res.write(':hb\n\n'); } catch { stop(); }
  }, ms);
  res.on('finish', stop);
  res.on('close', stop);
  res.on('error', (err) => {
    stop();
    logger.warn('sse', `response error after ${res.writableEnded ? 'end' : 'start'}: ${(err && (err.code || err.message)) || 'unknown'}`);
  });
  return timer;
}

module.exports = { keepAlive };
