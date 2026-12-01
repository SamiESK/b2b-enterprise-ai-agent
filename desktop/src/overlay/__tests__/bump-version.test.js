import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

const require = createRequire(import.meta.url);

// ── Every mac build gets its own version, automatically ────────────────────
//
// "each time i run a build, it should increment the version number... now it
// is always sticking with the same version number."
//
// electron-builder reads package.json's version to stamp the packaged app
// AND to write latest-mac.yml (the manifest electron-updater compares
// against on R2) — ship two builds under the same version and existing
// installs never see the second one as an update. The scheme here is
// "1.0.<build-number>" (see git history: one dedicated commit per bump,
// always +1 on the last segment), not semver with meaningful major/minor, so
// this only ever increments the LAST numeric segment.
//
// Deliberately does NOT commit to git — see scripts/bump-version.js's own
// header for why (a routine local build should never write to git history on
// its own).

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const { bumpVersionText } = require(path.join(DESKTOP, 'scripts', 'bump-version.js'));

describe('bumpVersionText', () => {
  it('increments only the last segment, preserving everything else byte-for-byte', () => {
    const raw = '{\n  "name": "quickmind",\n  "version": "1.0.1020",\n  "description": "x"\n}\n';
    const { updated, from, to } = bumpVersionText(raw);
    expect(from).toBe('1.0.1020');
    expect(to).toBe('1.0.1021');
    expect(updated).toBe('{\n  "name": "quickmind",\n  "version": "1.0.1021",\n  "description": "x"\n}\n');
    // Still valid JSON, and nothing besides the version line moved.
    expect(JSON.parse(updated)).toEqual({ name: 'quickmind', version: '1.0.1021', description: 'x' });
  });

  it('is idempotent to re-apply — running it twice keeps incrementing, never resets or throws', () => {
    const raw = '{\n  "version": "1.0.1020"\n}\n';
    const once = bumpVersionText(raw);
    const twice = bumpVersionText(once.updated);
    expect(twice.from).toBe('1.0.1021');
    expect(twice.to).toBe('1.0.1022');
  });

  it('returns null rather than throwing or corrupting the file when no version line is found', () => {
    expect(bumpVersionText('{\n  "name": "quickmind"\n}\n')).toBeNull();
  });

  it('does not touch git — the CLI entry point only reads/writes the file', () => {
    const src = readFileSync(path.join(DESKTOP, 'scripts', 'bump-version.js'), 'utf8');
    expect(src).not.toContain('execSync');
    expect(src).not.toContain("require('child_process')");
  });

  it('build:mac runs the bump before packaging, so a local build always gets a new version', () => {
    const pkg = readFileSync(path.join(DESKTOP, 'package.json'), 'utf8');
    const scripts = JSON.parse(pkg).scripts;
    expect(scripts['build:mac']).toMatch(/^node scripts\/bump-version\.js && /);
  });

  it("the real package.json's actual version line still matches the pattern this relies on", () => {
    const pkg = readFileSync(path.join(DESKTOP, 'package.json'), 'utf8');
    const result = bumpVersionText(pkg);
    expect(result).not.toBeNull();
  });
});

// ── A workflow's own version stamp is kept ────────────────────────────────
//
// auto-update.yml stamps 1.0.<run number> and publishes the dmg named with it.
// build:mac then bumped once more, so run 1032 built 1.0.1033 and the publish
// step went looking for a 1.0.1032 dmg that was never built. QM_KEEP_VERSION=1
// is how a workflow says "the version is already set".
describe('QM_KEEP_VERSION', () => {
  const ROOT = path.resolve(DESKTOP, '..');
  const workflow = (name) => readFileSync(path.join(ROOT, '.github', 'workflows', name), 'utf8');
  const buildMacStep = (src) => {
    const at = src.indexOf('run: npm run build:mac');
    if (at === -1) return null;
    const rest = src.slice(at);
    const end = rest.indexOf('\n      - name:');
    return end === -1 ? rest : rest.slice(0, end);
  };

  it('leaves package.json exactly as it was', () => {
    const pkgPath = path.join(DESKTOP, 'package.json');
    const before = readFileSync(pkgPath, 'utf8');
    const run = spawnSync(process.execPath, [path.join(DESKTOP, 'scripts', 'bump-version.js')], {
      env: { ...process.env, QM_KEEP_VERSION: '1' },
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(`keeping ${JSON.parse(before).version}`);
    expect(readFileSync(pkgPath, 'utf8')).toBe(before);
  });

  it('is set on the Mac build of every workflow that stamps its own version', () => {
    for (const name of ['apps.yml']) {
      const src = workflow(name);
      expect(src, name).toMatch(/npm version "\$VER"/);
      const step = buildMacStep(src);
      expect(step, `${name}: build:mac step not found`).toBeTruthy();
      expect(step, name).toMatch(/QM_KEEP_VERSION:\s*'1'/);
    }
  });
});
