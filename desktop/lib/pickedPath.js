'use strict';

const fs = require('fs');
const pathMod = require('path');

function pathKey(p, { platform = process.platform, realpath = fs.realpathSync } = {}) {
  if (!p || typeof p !== 'string') return null;
  const P = platform === 'win32' ? pathMod.win32 : pathMod;
  let r = P.resolve(p);
  try { r = realpath(r); } catch {}
  return platform === 'win32' ? r.toLowerCase() : r;
}

const ATTACH_LOG_EVENTS = Object.freeze(['picked', 'parsed', 'refused', 'added', 'rejected', 'removed', 'cleared', 'pasted']);

function attachLogLine(event, detail) {
  if (!ATTACH_LOG_EVENTS.includes(event)) return null;
  const d = detail && typeof detail === 'object' ? detail : {};
  const parts = [];
  for (const k of ['name', 'type', 'reason', 'count', 'size']) {
    if (d[k] == null) continue;
    const v = String(d[k]).replace(/[\r\n]+/g, ' ').slice(0, 160);
    parts.push(`${k}=${v}`);
  }
  return `[attach] ${event}${parts.length ? ' ' + parts.join(' ') : ''}`;
}

module.exports = { pathKey, ATTACH_LOG_EVENTS, attachLogLine };
