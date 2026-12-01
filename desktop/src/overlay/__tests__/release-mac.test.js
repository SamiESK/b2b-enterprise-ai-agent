import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

const require = createRequire(import.meta.url);

// ── npm run release:mac [-- --company <id>] ─────────────────────────────────
//
// One script makes QuickMind's Mac release and a company's (ADR 0037) on a Mac,
// for the days GitHub has no Mac runner ("yes set up the GOFSCO mac one too",
// 2026-11-04: GOFSCO's run #7 built Windows 1.0.7, its Mac job was cancelled
// after 15 minutes in the queue). Its steps are a pure plan, read here; the
// gates are listed once and must be at least CI's.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const { RELEASE_GATES, COMPANY_RELEASE_GATES, MEETING_ENGINE_GATES, PRODUCTION, COMPANY_CONFIG, parseArgs, releasePlan, main } = require(path.join(DESKTOP, 'scripts', 'release-mac.js'));
const { companyConfig } = require(path.join(DESKTOP, 'scripts', 'company-build.js'));
const pkg = JSON.parse(readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));
const GOFSCO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
const line = (s) => s.args.join(' ');

describe('npm run release:mac', () => {
  it('is release-mac.js, for QuickMind and for a company alike', () => {
    expect(pkg.scripts['release:mac']).toBe('node scripts/release-mac.js');
    expect(pkg.scripts['publish:mac']).toBe('bash scripts/publish-mac.sh');
  });
});

describe('QuickMind\'s release', () => {
  const plan = releasePlan({ env: {}, pkg });

  it('takes the number from QuickMind\'s feed, then builds without bumping it again', () => {
    expect(plan.steps.map(line)).toEqual(['scripts/release-version.js', 'run build:mac']);
    expect(plan.steps[0].env.QM_FEED_URL).toBeUndefined();
    expect(plan.steps[1].env.QM_KEEP_VERSION).toBe('1');
    expect(plan.out).toBe('dist');
  });

  it('builds against the production server unless an address is exported, as CI does', () => {
    expect(plan.steps[1].env.API_BASE_URL).toBe('https://api.tryquickmind.com');
    expect(plan.steps[1].env.AUTH_URL).toBe('https://api.tryquickmind.com');
    const own = releasePlan({ env: { API_BASE_URL: 'https://staging.example.com', AUTH_URL: '' }, pkg });
    expect(own.steps[1].env.API_BASE_URL).toBe('https://staging.example.com');
    expect(own.steps[1].env.AUTH_URL).toBe(PRODUCTION); // empty means unset, as ${AUTH_URL:-…} did
  });
});

describe('a company\'s release (ADR 0037)', () => {
  // A QM_FEED_URL left in the shell must not move a company's numbering elsewhere.
  const plan = releasePlan({ company: GOFSCO, env: { QM_FEED_URL: 'https://elsewhere.example/' }, pkg });

  it('makes the company\'s app, numbers it from the company\'s feed, builds it with the company\'s config', () => {
    expect(plan.steps.map(line)).toEqual([
      `scripts/company-build.js --company ${GOFSCO} --api https://api.tryquickmind.com`,
      'scripts/release-version.js',
      `run build:mac:company -- --config ${COMPANY_CONFIG}`,
    ]);
    expect(plan.out).toBe('dist-company');
    expect(companyConfig(pkg.build, { companyId: GOFSCO, name: 'GOFSCO' }).directories.output).toBe(plan.out);
  });

  it('reads its number from the feed the app will follow: the one company-build.js bakes in', () => {
    const baked = companyConfig(pkg.build, { companyId: GOFSCO, name: 'GOFSCO' }).publish[0].url;
    expect(baked).toBe(`https://pub-5fe1f33ffd044f149f21750c66b3f161.r2.dev/companies/${GOFSCO}/`);
    expect(plan.feed).toBe(baked);
    expect(plan.steps[1].env.QM_FEED_URL).toBe(baked);
  });

  it('reads the company from the server its app will talk to', () => {
    const staging = releasePlan({ company: GOFSCO, env: { API_BASE_URL: 'https://staging.example.com' }, pkg });
    expect(line(staging.steps[0])).toContain('--api https://staging.example.com');
    expect(staging.steps[2].env.API_BASE_URL).toBe('https://staging.example.com');
  });

  // A company's app has no meetings (2026-11-08): build:mac:company stages no
  // meeting engine, and the two gates that require one are not set.
  it('passes QuickMind\'s gates but the meeting engine\'s two', () => {
    expect(MEETING_ENGINE_GATES).toEqual(['QM_REQUIRE_MAC_BUNDLE', 'QM_REQUIRE_WHISPER_BUNDLE']);
    for (const [k, v] of Object.entries(RELEASE_GATES)) {
      if (MEETING_ENGINE_GATES.includes(k)) expect(plan.steps[2].env[k], k).toBeUndefined();
      else expect(plan.steps[2].env[k], k).toBe(v);
    }
    expect(Object.keys(COMPANY_RELEASE_GATES).sort()).toEqual(Object.keys(RELEASE_GATES).filter((k) => !MEETING_ENGINE_GATES.includes(k)).sort());
  });
});

describe('the release gates', () => {
  function job(file, name) {
    const text = readFileSync(path.join(DESKTOP, '..', '.github', 'workflows', file), 'utf8');
    const start = text.indexOf(`\n  ${name}:\n`);
    expect(start, `${file} has a ${name} job`).toBeGreaterThan(-1);
    const rest = text.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  }

  it('include every gate CI\'s company Mac job turns on', () => {
    for (const [file, name, gates] of [['apps.yml', 'mac', COMPANY_RELEASE_GATES]]) {
      const on = [...job(file, name).matchAll(/^\s+(QM_[A-Z_]+):\s*'1'\s*$/gm)].map((m) => m[1]);
      expect(on.length, `${file} ${name}`).toBeGreaterThan(3);
      for (const gate of on) expect(gates[gate], `${file} ${name}: ${gate}`).toBe('1');
    }
    // A company's Mac job has no meeting engine to require (2026-11-08).
    for (const gate of MEETING_ENGINE_GATES) expect(job('apps.yml', 'mac')).not.toContain(gate);
    // Stricter than CI where CI reads a variable: the native transcriber is required here.
    expect(RELEASE_GATES.QM_REQUIRE_MAC_BUNDLE).toBe('1');
    expect(RELEASE_GATES.QM_BACKDROP_ARCH).toBe('arm64');
  });
});

describe('what release-mac.js accepts', () => {
  it('a company id, in either spelling, and nothing else', () => {
    expect(parseArgs([])).toEqual({ company: null });
    expect(parseArgs(['--company', GOFSCO])).toEqual({ company: GOFSCO });
    expect(parseArgs([`--company=${GOFSCO.toUpperCase()}`])).toEqual({ company: GOFSCO });
    expect(() => parseArgs(['--company'])).toThrow(/needs the company's id/);
    expect(() => parseArgs(['--company', 'GOFSCO'])).toThrow(/is not a company id/);
    expect(() => parseArgs(['--company', '--publish'])).toThrow(/needs the company's id/);
    expect(() => parseArgs(['--mac'])).toThrow(/unknown option --mac/);
  });
});

describe('release-mac.js runs the plan', () => {
  const quiet = () => {
    const lines = [];
    return { lines, log: { log: (m) => lines.push(m), error: (m) => lines.push(m) } };
  };

  it('runs every step in order and says what to publish next', () => {
    const ran = [];
    const { lines, log } = quiet();
    const code = main(['--company', GOFSCO], { run: (s) => { ran.push(line(s)); return 0; }, env: {}, platform: 'darwin', log });
    expect(code).toBe(0);
    expect(ran).toEqual([
      `scripts/company-build.js --company ${GOFSCO} --api https://api.tryquickmind.com`,
      'scripts/release-version.js',
      `run build:mac:company -- --config ${COMPANY_CONFIG}`,
    ]);
    expect(lines[lines.length - 1]).toContain(`Next: npm run publish:mac -- --company ${GOFSCO}`);
  });

  it('stops at the first step that fails', () => {
    const ran = [];
    const { lines, log } = quiet();
    const code = main(['--company', GOFSCO], { run: (s) => { ran.push(line(s)); return ran.length === 2 ? 1 : 0; }, env: {}, platform: 'darwin', log });
    expect(code).toBe(1);
    expect(ran).toHaveLength(2);
    expect(lines.join('\n')).toMatch(/the version failed \(exit 1\)\. Nothing was published\./);
  });

  it('builds nothing on a dev .env\'s localhost, or off a Mac', () => {
    const ran = [];
    const { lines, log } = quiet();
    expect(main([], { run: (s) => { ran.push(s); return 0; }, env: { API_BASE_URL: 'http://localhost:5000' }, platform: 'darwin', log })).toBe(1);
    expect(lines.join('\n')).toMatch(/API_BASE_URL=http:\/\/localhost:5000, which is not https/);
    expect(main([], { run: (s) => { ran.push(s); return 0; }, env: {}, platform: 'linux', log })).toBe(1);
    expect(ran).toEqual([]);
  });
});
