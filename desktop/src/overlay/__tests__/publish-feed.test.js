import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── PUBLISHING TO THE R2 UPDATE FEED ─────────────────────────────────────────
//
// scripts/publish-mac.sh publishes a Mac release built locally, QuickMind's or
// a company's (--company <id>; run against a stand-in bucket in
// publish-mac-run.test.js; apps.yml's publish steps are held in
// company-build.test.js). It must follow these rules:
//
//  · the manifest (latest.yml / latest-mac.yml) is uploaded AFTER the files it
//    names — an app checking mid-upload must never be pointed at a missing file;
//  · the installer is also copied to a FIXED name under download/, which the
//    website's /download/{mac,windows} redirects point at. They used to point
//    at one versioned file, and the prune deleted it on the next publish, so
//    the site's download button broke with every release;
//  · nothing unsigned goes out.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const idx = (src, needle) => {
  const i = src.indexOf(needle);
  expect(i, `expected to find: ${needle}`).toBeGreaterThan(-1);
  return i;
};

describe('scripts/publish-mac.sh', () => {
  const sh = read('scripts/publish-mac.sh');

  it('is wired as npm run publish:mac', () => {
    expect(JSON.parse(read('package.json')).scripts['publish:mac']).toBe('bash scripts/publish-mac.sh');
  });

  it('refuses an app that is not Developer ID signed and stapled', () => {
    expect(sh).toContain('"Developer ID Application:"*)');
    expect(sh).toMatch(/xcrun stapler validate "\$APP"[^\n]*\n\s*\|\| die/);
  });

  // The app's own number, not package.json's: release:mac rewrites package.json
  // for every build, QuickMind's and a company's (2026-11-04), so after both
  // it names the second, and the first's finished dist/ would read as stale.
  it('refuses a dist/ that mixes two builds, by the app\'s own version', () => {
    expect(sh).toContain('plutil -extract CFBundleShortVersionString raw -o - "$APP/Contents/Info.plist"');
    expect(sh).toMatch(/\[ "\$APP_VER" = "\$VER" \] \\\n\s*\|\| die/);
    expect(sh).not.toMatch(/package\.json'\)\.version/);
  });

  // Local releases came out 1.0.1021 against a live 1.0.1077 (2026-11-04):
  // no Mac would be offered it, and the prune would delete the build they run.
  it('refuses a version that is not newer than the one installed Macs run, before anything is uploaded', () => {
    expect(sh).toContain('"${FEED}latest-mac.yml?t=$(date +%s)"');
    expect(sh).toMatch(/\[ "\$NEWER" = yes \] \\\n\s*\|\| die "\$VER is not newer than the Mac version installed apps run/);
    expect(idx(sh, '[ "$NEWER" = yes ]')).toBeLessThan(idx(sh, 'put "$DIST/$f" "$PREFIX$f"'));
  });

  // Run against a stand-in bucket in publish-mac-run.test.js; here, the order.
  it('checks the app is the one this feed is for before anything is uploaded or signed off', () => {
    const check = idx(sh, '[ "${BAKED%/}" = "${FEED%/}" ]');
    expect(check).toBeLessThan(idx(sh, 'if [ "$DMG_ONLY" = 1 ]; then'));
    expect(check).toBeLessThan(idx(sh, 'put "$DIST/$f" "$PREFIX$f"'));
    expect(sh).toContain('"$APP/Contents/Resources/app-update.yml"');
  });

  it('stops when the live feed cannot be read, and lets only a first release (404) through', () => {
    expect(sh).toMatch(/404\) LIVE_VER="" ;;/);
    expect(sh).toMatch(/\*\) rm -f "\$LIVE_YML"; die "could not read the live/);
  });

  it('uploads latest-mac.yml last, after the fixed-name dmg', () => {
    const files = idx(sh, 'put "$DIST/$f" "$PREFIX$f"');
    // lastIndexOf: the full publish's copy, not the --dmg-only branch's earlier one.
    const stable = sh.lastIndexOf('put "$DIST/$DMG" "$STABLE_DMG"');
    const manifest = idx(sh, 'put "$MANIFEST" "${PREFIX}latest-mac.yml"');
    expect(stable).toBeGreaterThan(files);
    expect(manifest).toBeGreaterThan(stable);
  });

  it('keeps the R2 token apart from the AWS credentials used for the API', () => {
    expect(sh).toContain('AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"');
    expect(sh).toContain('env -u AWS_PROFILE');
  });

  it('reads the R2 token from the repo-root .env without sourcing it', () => {
    expect(sh).toMatch(/from_env_file R2_ACCESS_KEY_ID/);
    expect(sh).not.toMatch(/^\s*(source|\.)\s+[^\n]*\.env/m);
    // An AWS key (20 chars) is the usual mix-up — say so instead of letting R2 reject it.
    expect(sh).toMatch(/\$\{#R2_ACCESS_KEY_ID\} -eq 32/);
  });

  it('--dmg-only writes only the website copy and exits before the feed', () => {
    const branch = sh.slice(idx(sh, 'if [ "$DMG_ONLY" = 1 ]; then'), idx(sh, '# ── Would it open'));
    expect(branch).toContain('put "$DIST/$DMG" "$STABLE_DMG"');
    expect(branch).toContain('exit 0');
    expect(branch).not.toContain('latest-mac.yml');
    expect(branch).not.toMatch(/delete-object|s3 rm/);
    // The signing checks come after it, so the full publish still enforces them.
    expect(idx(sh, 'if [ "$DMG_ONLY" = 1 ]; then')).toBeLessThan(idx(sh, 'xcrun stapler validate'));
  });

  it('does not say done until the bucket and the public URL both have the file', () => {
    // aws s3 cp exited 0 twice and the dmg never reached the bucket.
    expect(sh).toMatch(/s3api head-object/);
    expect(sh).toContain('%{http_code}');
    const branch = sh.slice(idx(sh, 'if [ "$DMG_ONLY" = 1 ]; then'), idx(sh, '# ── Would it open'));
    expect(idx(branch, 'verify "$STABLE_DMG"')).toBeLessThan(idx(branch, 'done:'));
    expect(sh).toContain('verify "${PREFIX}latest-mac.yml" "$MANIFEST"');
  });

  it('uploads with direct PutObject requests, never the aws s3 transfer manager', () => {
    // A Homebrew aws-cli 2.36 (Python 3.14) `s3 cp` exited 0 and uploaded nothing.
    const code = sh.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    expect(code).not.toMatch(/\bs3 (cp|mv|sync|rm)\b/);
    expect(sh).toMatch(/s3api put-object/);
    expect(sh).toMatch(/s3api delete-object/);
  });

  it('prunes only Mac files, in the feed\'s own folder (the root, or one company\'s)', () => {
    expect(sh).toContain('r2 s3 ls "$BUCKET/$PREFIX"');
    expect(sh).toContain('--key "$PREFIX$key"');
    // What goes is scripts/feed-prune.js's rule, the one every feed uses (feed-prune.test.js).
    expect(sh).toContain('| node scripts/feed-prune.js --platform mac --current "$VER" \\');
    expect(sh).not.toMatch(/Setup/);
    expect(sh).not.toMatch(/s3 ls[^\n]*--recursive/);
  });

  it('a company\'s folder comes from lib/companyFeed.js, a checked id, never typed', () => {
    expect(sh).toContain('require("./lib/companyFeed").folderFor(process.argv[1])');
    expect(sh).toContain('companies/????????-????-????-????-????????????) ;;');
    expect(sh).toContain('STABLE_DMG="${PREFIX}download/mac.dmg"');
  });
});
