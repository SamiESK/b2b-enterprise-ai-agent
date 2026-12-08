'use strict';


const fs   = require('fs');
const path = require('path');

const SRC_DIR  = path.join(__dirname, '..', '..', 'server');
const DEST_DIR = path.join(__dirname, '..', 'server');
const FILES    = ['apiClient.js', 'auth.js', 'authConfig.js', 'authIssuers.js', 'mfa.js', 'fileGenerator.js', 'fileSpecGuard.js', 'diagramLayout.js', 'pptxTheme.js', 'styleContext.js', 'dictationCues.js', 'dictationCase.js', 'aboutYou.js'];

fs.mkdirSync(DEST_DIR, { recursive: true });
for (const f of FILES) {
  const src = path.join(SRC_DIR, f);
  if (!fs.existsSync(src)) {
    console.error(`[stage-server] Missing source: ${src}`);
    process.exit(1);
  }
  fs.copyFileSync(src, path.join(DEST_DIR, f));
  console.log(`[stage-server] Staged server/${f}`);
}

const staged = new Set(FILES.map((f) => f.replace(/\.js$/, '')));
const missing = [];
for (const f of FILES) {
  const body = fs.readFileSync(path.join(SRC_DIR, f), 'utf8');
  for (const line of body.split('\n')) {
    if (/\btry\s*\{/.test(line)) continue;
    for (const m of line.matchAll(/require\(['"]\.\/([^'"]+)['"]\)/g)) {
      const dep = m[1].replace(/\.js$/, '');
      if (!staged.has(dep)) missing.push(`server/${f} requires ./${m[1]}`);
    }
  }
}
if (missing.length) {
  console.error(
    '[stage-server] ERROR: staged files import modules that are NOT staged:\n' +
    missing.map((x) => `  ${x}`).join('\n') +
    '\n  The packaged app would throw MODULE_NOT_FOUND at runtime.\n' +
    '  Add them to FILES above, or drop the import.'
  );
  process.exit(1);
}
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const packaged = new Set([...((pkg.build && pkg.build.files) || []), ...require('./scramble-app').SCRAMBLED]);
const unpackaged = FILES.filter((f) => !packaged.has(`server/${f}`));
if (unpackaged.length) {
  console.error(
    '[stage-server] ERROR: staged but NOT in package.json build.files:\n' +
    unpackaged.map((f) => `  server/${f}`).join('\n') +
    '\n  electron-builder would drop these from the asar and the installed app\n' +
    '  would throw MODULE_NOT_FOUND. Add them to build.files.'
  );
  process.exit(1);
}
console.log(`[stage-server] ok — ${FILES.length} files staged, imports resolved, all in build.files.`);
