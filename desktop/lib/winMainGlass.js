'use strict';

const MODES = Object.freeze(['system', 'composition', 'wca']);
const DEFAULT_MODE = 'composition';

function winMainGlassMode(env = process.env) {
  const m = String((env && env.QM_WIN_MAIN_GLASS) || '').trim().toLowerCase();
  return MODES.includes(m) ? m : DEFAULT_MODE;
}

module.exports = { MODES, DEFAULT_MODE, winMainGlassMode };
