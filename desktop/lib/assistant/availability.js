'use strict';


const ASSISTANT_RELEASED = false;

function _isPackaged() {
  try { const { app } = require('electron'); return !app || app.isPackaged !== false; } catch { return true; }
}

function assistantAvailable({ env = process.env, packaged } = {}) {
  if (ASSISTANT_RELEASED) return true;
  const isPackaged = typeof packaged === 'boolean' ? packaged : _isPackaged();
  return !isPackaged && String((env && env.QM_ASSISTANT) || '').trim() === '1';
}

module.exports = { assistantAvailable, ASSISTANT_RELEASED };
