'use strict';


const MAX = 200;

function _ts(h) {
  const t = new Date(h && (h.lastInteractedAt || h.timestamp) || 0).getTime();
  return Number.isFinite(t) ? t : 0;
}

function _firstUserText(h) {
  const msgs = Array.isArray(h && h.messages) ? h.messages : [];
  const m = msgs.find((x) => x && x.role === 'user' && typeof x.content === 'string' && x.content.trim());
  const text = (m && m.content) || (h && h.sourceText) || (h && h.title) || '';
  return String(text).replace(/\s+/g, ' ').trim().slice(0, 80).toLowerCase();
}

function fingerprint(h) {
  const started = new Date(h && h.timestamp || 0);
  const minute = Number.isFinite(started.getTime()) ? started.toISOString().slice(0, 16) : '';
  return `${_firstUserText(h)}|${minute}`;
}

function _serverMinted(h) { return typeof (h && h.id) === 'string' && !h.id.startsWith('hist_'); }
function _msgCount(h) { return Array.isArray(h && h.messages) ? h.messages.length : (Number(h && h.messageCount) || 0) * 2; }

function prefer(a, b) {
  if (_serverMinted(a) !== _serverMinted(b)) return _serverMinted(a) ? a : b;
  if (_msgCount(a) !== _msgCount(b)) return _msgCount(a) > _msgCount(b) ? a : b;
  return _ts(a) >= _ts(b) ? a : b;
}

function mergeCloudHistory(cloud, local, { max = MAX } = {}) {
  const c = Array.isArray(cloud) ? cloud : [];
  const l = Array.isArray(local) ? local : [];
  const cloudIds = new Set(c.map((h) => h && h.id));
  const localOnly = l.filter((h) => h && !cloudIds.has(h.id));
  const byPrint = new Map();
  for (const h of [...c, ...localOnly]) {
    if (!h || !h.id) continue;
    const key = fingerprint(h);
    const cur = byPrint.get(key);
    byPrint.set(key, cur ? prefer(cur, h) : h);
  }
  return [...byPrint.values()].sort((a, b) => _ts(b) - _ts(a)).slice(0, max);
}

module.exports = { mergeCloudHistory, fingerprint, prefer };
