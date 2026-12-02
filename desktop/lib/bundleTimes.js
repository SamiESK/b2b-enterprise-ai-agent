'use strict';


const fs = require('fs');
const path = require('path');

const FIXED = new Date('2020-01-01T00:00:00Z');

async function fixTimes(root, when = FIXED) {
  const visit = async (p) => {
    const st = await fs.promises.lstat(p);
    if (st.isSymbolicLink()) {
      try { await fs.promises.lutimes(p, when, when); } catch { }
      return 1;
    }
    let count = 1;
    if (st.isDirectory()) for (const name of await fs.promises.readdir(p)) count += await visit(path.join(p, name));
    await fs.promises.utimes(p, when, when);
    return count;
  };
  return visit(root);
}

module.exports = { fixTimes, FIXED };
