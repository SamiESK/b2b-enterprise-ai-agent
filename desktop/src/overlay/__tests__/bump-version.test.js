import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

const require = createRequire(import.meta.url);


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const { bumpVersionText } = require(path.join(DESKTOP, 'scripts', 'bump-version.js'));

describe('bumpVersionText', () => {
  it('increments only the last segment, preserving everything else byte-for-byte', () => {
    const raw = '{\n  "name": "quickmind",\n  "version": "1.0.1020",\n  "description": "x"\n}\n';
    const { updated, from, to } = bumpVersionText(raw);
    expect(from).toBe('1.0.1020');
    expect(to).toBe('1.0.1021');
    expect(updated).toBe('{\n  "name": "quickmind",\n  "version": "1.0.1021",\n  "description": "x"\n}\n');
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
