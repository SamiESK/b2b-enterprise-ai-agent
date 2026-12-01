'use strict';

/**
 * stage-server.js — Copy the client-safe server modules the desktop app loads at
 * runtime (apiClient.js, auth.js, fileGenerator.js, styleContext.js) into
 * desktop/server/ before packaging. fileGenerator runs in the desktop process to
 * re-create AI-generated files (PDF/DOCX/XLSX) on download; styleContext is the
 * single definition of the writing-style classifier, which the local-cleanup
 * fast path has to agree with exactly.
 *
 * Why: electron-builder cannot pack files sourced from OUTSIDE the app root
 * (../server) into an asar archive — it errors with "must be under .../desktop/".
 * Staging them locally keeps the require path (`__dirname/server/...`) identical
 * inside the asar while satisfying the packager. desktop/server/ is gitignored.
 */

const fs   = require('fs');
const path = require('path');

const SRC_DIR  = path.join(__dirname, '..', '..', 'server');
const DEST_DIR = path.join(__dirname, '..', 'server');
// authIssuers.js is here because auth.js requires it (ADR 0008). A hand-kept
// list like this silently rots the moment a staged file gains a sibling import:
// the copy succeeds, packaging succeeds, and the app fails at RUNTIME with
// MODULE_NOT_FOUND — which is how 1.0.968 shipped an app that could not sign in.
// mfa.js is the two-step gate ipc/auth.js runs on EVERY sign-in completion
// (ADR 0010). It was left off this list when two-step shipped, so 1.0.1020's
// packaged app exchanged the Google code successfully and then threw
// "hasVerifiedFactor is not a function" — no build without it can sign in.
// A test now cross-checks this list against what ipc/auth.js requires.
// dictationCues.js is the self-correction detector ipc/pill.js's local
// fast path shares with the server, for the same reason styleContext is here.
// aboutYou.js holds the onboarding questions' choices, which the server also
// validates against (ipc/auth.js reads it for the About you screens).
// dictationCase.js is the first-letter rule (capital to start a sentence,
// lowercase to carry one on), shared with the server for the same reason.
const FILES    = ['apiClient.js', 'auth.js', 'authConfig.js', 'authIssuers.js', 'mfa.js', 'fileGenerator.js', 'styleContext.js', 'dictationCues.js', 'dictationCase.js', 'aboutYou.js'];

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

// Every relative require in a staged file must ALSO be staged. Without this the
// list above is only correct until someone adds an import to server/auth.js and
// never opens this script — a failure that costs a release to discover, because
// packaging is perfectly happy and only the installed app breaks.
// A require inside a try/catch is OPTIONAL by construction — fileGenerator.js
// does exactly that for ./logger and falls back to console, deliberately, to
// keep the server's config surface out of a signed client bundle. Only an
// unguarded require can throw MODULE_NOT_FOUND, so only those are errors.
const staged = new Set(FILES.map((f) => f.replace(/\.js$/, '')));
const missing = [];
for (const f of FILES) {
  const body = fs.readFileSync(path.join(SRC_DIR, f), 'utf8');
  for (const line of body.split('\n')) {
    if (/\btry\s*\{/.test(line)) continue;   // guarded: optional by design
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
// Staging a file is only half the job: electron-builder has its OWN allowlist in
// package.json build.files, and a file absent from THAT is copied here and then
// left out of the asar. That is how 1.0.969 shipped: authIssuers.js was staged
// correctly and still MODULE_NOT_FOUND at runtime, because the second list had
// never heard of it. Two hand-kept lists that must agree, so make them prove it.
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
// Since 2026-11-25 the app's own .js reach the package scrambled, through
// build/scrambled (scramble-app.js SCRAMBLED, which takes this script's FILES).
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
