'use strict';


const BASE = ['quickmind', 'electron'];

function _escape(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function ownNames(appName) {
  let name = appName;
  if (name === undefined) {
    try { const { app } = require('electron'); name = app && typeof app.getName === 'function' ? app.getName() : ''; } catch { name = ''; }
  }
  const out = [...BASE];
  const n = String(name || '').trim().toLowerCase();
  if (n && !out.includes(n)) out.push(n);
  return out;
}

function exactRe(appName) {
  return new RegExp(`^(${ownNames(appName).map(_escape).join('|')})$`, 'i');
}

function anyRe(appName) {
  const names = ownNames(appName);
  const parts = names.map((n) => (BASE.includes(n) ? _escape(n) : (n.length >= 3 ? `\\b${_escape(n)}\\b` : null))).filter(Boolean);
  return new RegExp(parts.join('|'), 'i');
}

module.exports = { ownNames, exactRe, anyRe };
