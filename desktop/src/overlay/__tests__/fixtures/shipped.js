'use strict';

/**
 * Is a project file in the packaged app? package.json's build.files is an
 * allowlist of globs, and since 2026-11-25 the app's own .js files come
 * through ONE FileSet from build/scrambled (scripts/scramble-app.js SCRAMBLED),
 * not named one by one. Every packaging check asks here, so it answers for
 * both ways in.
 */
const fs = require('fs');
const path = require('path');

const DESKTOP = path.resolve(__dirname, '..', '..', '..', '..');
const PKG = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));
const { SCRAMBLED, appFiles } = require(path.join(DESKTOP, 'scripts', 'scramble-app.js'));
const PATTERNS = PKG.build.files.filter((g) => typeof g === 'string');

const globRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  .replace(/\*\*\/\*/g, '.*').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*') + '$');

/** True when the packaged app holds this project-relative file. */
function ships(file) {
  if (PATTERNS.some((g) => globRe(g).test(file))) return true;
  if (!file.endsWith('.js')) return false;
  if (file.includes('__tests__')) return false;
  // server/<name>.js is shipped when stage-server.js stages it (named in SCRAMBLED),
  // whether or not this test run has staged it.
  if (file.startsWith('server/')) return SCRAMBLED.includes(file);
  return SCRAMBLED.some((g) => globRe(g).test(file)) && appFiles().includes(file);
}

/** True when this glob is one the package takes files by (listed, or scrambled). */
function shipsPattern(glob) {
  return PATTERNS.includes(glob) || SCRAMBLED.includes(glob);
}

module.exports = { ships, shipsPattern, PATTERNS };
