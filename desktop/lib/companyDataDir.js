'use strict';

const fs = require('fs');
const path = require('path');

function hasData(dir, fsx) {
  try { return fsx.readdirSync(dir).length > 0; } catch { return false; }
}

function resolve({ appData, name, dataDir, fsx = fs, log = console.log }) {
  const keep = path.join(appData, dataDir);
  if (!name || name === dataDir) return keep;
  const renamed = path.join(appData, name);
  if (hasData(keep, fsx) || !hasData(renamed, fsx)) return keep;
  try {
    fsx.rmSync(keep, { recursive: true, force: true });
    fsx.renameSync(renamed, keep);
    log(`[companyDataDir] moved "${name}" back to "${dataDir}", the folder this app keeps`);
    return keep;
  } catch (e) {
    log(`[companyDataDir] could not move "${name}" to "${dataDir}" (${e.message}); using "${name}" for now`);
    return renamed;
  }
}

module.exports = { resolve };
