'use strict';

/**
 * assistant/availability.js — is QuickMind Assistant in this build at all?
 * (ADR 0025)
 *
 * 2026-10-13: the Assistant is in alpha, and the owner does not want anyone
 * to see it or turn it on by accident. While ASSISTANT_RELEASED is false:
 *   - Settings never shows it: ipc/settings.js reports it unsupported, so its
 *     section stays hidden, and saving it on does nothing;
 *   - an "on" already saved on this Mac is ignored;
 *   - a command never tells the server it is there (policy.requestFields), so
 *     the server, which has its own switch, never offers an action;
 *   - the controller refuses a run without a word, and nothing listens for
 *     the user's input on its behalf.
 *
 * To try it while it is unreleased, run an unpackaged build (npm start) with
 * QM_ASSISTANT=1. A packaged build ignores that, so no installed copy can be
 * switched on from outside.
 */

const ASSISTANT_RELEASED = false;

function _isPackaged() {
  // Unknown counts as packaged: the developer switch fails closed.
  try { const { app } = require('electron'); return !app || app.isPackaged !== false; } catch { return true; }
}

/** Is QuickMind Assistant available in this build? */
function assistantAvailable({ env = process.env, packaged } = {}) {
  if (ASSISTANT_RELEASED) return true;
  const isPackaged = typeof packaged === 'boolean' ? packaged : _isPackaged();
  return !isPackaged && String((env && env.QM_ASSISTANT) || '').trim() === '1';
}

module.exports = { assistantAvailable, ASSISTANT_RELEASED };
