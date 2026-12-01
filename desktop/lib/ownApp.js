'use strict';

/**
 * ownApp.js — the names this app goes by, so it can tell its own windows from
 * everyone else's (the app in front, the paste target, the screen to read, the
 * app holding the microphone).
 *
 * That used to be the word "quickmind" (and "electron" in a dev run) written
 * into a dozen checks. A company's own app (ADR 0037) is named for the company,
 * so those checks would have taken its own windows for another app's: read
 * itself as the screen, paste into itself. Every such check asks here now.
 *
 * The app's name is final before any module that builds these is loaded
 * (main.js names the app on its first lines), so they can be built once.
 */

const BASE = ['quickmind', 'electron'];

function _escape(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** Every name this app answers to, lower case. */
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

/** Matches a name that IS this app ("QuickMind", "Electron", "Acme"). */
function exactRe(appName) {
  return new RegExp(`^(${ownNames(appName).map(_escape).join('|')})$`, 'i');
}

/**
 * Matches a name or title that MENTIONS this app ("QuickMind Helper",
 * "Acme — Settings"). A company's name counts only as a whole word and only
 * when it is at least three characters, so a short name cannot match every app.
 */
function anyRe(appName) {
  const names = ownNames(appName);
  const parts = names.map((n) => (BASE.includes(n) ? _escape(n) : (n.length >= 3 ? `\\b${_escape(n)}\\b` : null))).filter(Boolean);
  return new RegExp(parts.join('|'), 'i');
}

module.exports = { ownNames, exactRe, anyRe };
