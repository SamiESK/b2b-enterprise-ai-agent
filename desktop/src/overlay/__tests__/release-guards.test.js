import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';
import { createRequire as __cr } from 'module';
const { ships, shipsPattern } = __cr(import.meta.url)('./fixtures/shipped.js');

const require = createRequire(import.meta.url);


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

describe('every optional build step can be made fatal for a release', () => {
  const GUARDS = [
    { file: 'scripts/sign-windows.js',        env: 'QM_REQUIRE_SIGNING',        what: 'Windows code signing' },
    { file: 'scripts/stage-mac-helper.js',    env: 'QM_REQUIRE_MAC_BUNDLE',     what: 'the native Swift mac transcriber' },
    { file: 'scripts/stage-whisper-helper.js', env: 'QM_REQUIRE_WHISPER_BUNDLE', what: 'the bundled whisper model' },
    { file: 'scripts/notarize.js',            env: 'QM_REQUIRE_NOTARIZATION',   what: 'macOS notarization' },
  ];

  for (const g of GUARDS) {
    it(`${g.what} refuses to skip under ${g.env}=1`, () => {
      const src = read(g.file);
      expect(src, `${g.file} must read ${g.env}`).toContain(g.env);
      expect(
        /throw new Error|process\.exit\(1\)|die\(/.test(src),
        `${g.file} must abort (throw / exit(1) / die) when ${g.env}=1`,
      ).toBe(true);
    });
  }

  it('the default (unset) path still degrades quietly, so local builds work', () => {
    const notarize = read('scripts/notarize.js');
    expect(notarize).toMatch(/console\.log\(.\[notarize\] Skipping/);
    expect(notarize).toMatch(/QM_REQUIRE_NOTARIZATION === '1'/);
    expect(notarize).toMatch(/Gatekeeper|auto-update/i);
  });

  it('notarization is wired as the afterSign hook, with hardened runtime + entitlements', () => {
    const pkg = JSON.parse(read('package.json'));
    const mac = pkg.build && pkg.build.mac;
    expect(pkg.build.afterSign).toBe('scripts/notarize.js');
    expect(mac.hardenedRuntime).toBe(true);
    expect(mac.entitlements).toBeTruthy();
    expect(mac.entitlementsInherit).toBeTruthy();
    expect(() => read(mac.entitlements)).not.toThrow();
  });

  it('electron-builder leaves notarization to the afterSign hook', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.build.mac.notarize).toBe(false);
  });

  describe('build.files covers what the main process reads at runtime', () => {
    const covered = (p) => ships(p);

    it('extension/ — deployed on every darwin boot (lib/extensionBridge.js)', () => {
      for (const f of ['extension/manifest.json', 'extension/background.js']) {
        expect(covered(f), `${f} is not matched by any build.files glob`).toBe(true);
      }
    });

    it('scripts/qm-native-host.js — the darwin native-messaging host', () => {
      expect(covered('scripts/qm-native-host.js')).toBe(true);
      expect(covered('scripts/sign-windows.js')).toBe(false);
      expect(covered('scripts/notarize.js')).toBe(false);
    });

    it('every server module ipc/auth.js and main.js load is in stage-server.js AND build.files', () => {
      const mainSrc = read('main.js') + read('ipc/auth.js') + read('ipc/pill.js');
      const used = new Set();
      for (const m of mainSrc.matchAll(/_serverRequire\('([^']+)'\)|serverPath, '([^']+)'|_sharedServerModule\('([^']+)'\)/g)) used.add(m[1] || m[2] || m[3]);
      expect(used.size).toBeGreaterThanOrEqual(3);
      expect(used.has('dictationCues')).toBe(true);
      const stage = read('scripts/stage-server.js');
      for (const mod of used) {
        expect(stage, `stage-server.js does not stage server/${mod}.js`).toContain(`'${mod}.js'`);
        expect(covered(`server/${mod}.js`), `server/${mod}.js is not in build.files`).toBe(true);
      }
      for (const mod of used) {
        expect(() => readFileSync(path.resolve(DESKTOP, '..', 'server', `${mod}.js`))).not.toThrow();
      }
    });

    it('the staged server trio, and nothing that drags server config in', () => {
      for (const f of ['server/apiClient.js', 'server/auth.js', 'server/fileGenerator.js']) {
        expect(covered(f), `${f} missing`).toBe(true);
      }
      const fg = readFileSync(path.resolve(DESKTOP, '..', 'server', 'fileGenerator.js'), 'utf8');
      expect(fg).toMatch(/try \{ logger = require\('\.\/logger'\); \} catch \{ logger = console; \}/);
      expect(covered('server/config.js')).toBe(false);
    });
  });

  it('the quickmind:// scheme is declared, or the OAuth fallback is dead when packaged', () => {
    const protocols = JSON.parse(read('package.json')).build.protocols;
    expect(protocols, 'build.protocols missing').toBeTruthy();
    expect(protocols.some((p) => (p.schemes || []).includes('quickmind'))).toBe(true);
  });

  it('macOS declares a usage description for every permission the app requests', () => {
    const info = JSON.parse(read('package.json')).build.mac.extendInfo || {};
    for (const key of [
      'NSMicrophoneUsageDescription',
      'NSAppleEventsUsageDescription',
      'NSAccessibilityUsageDescription',
      'NSScreenRecordingUsageDescription',
      'NSAudioCaptureUsageDescription',
      'NSSpeechRecognitionUsageDescription',
    ]) {
      expect(info[key], `${key} missing from build.mac.extendInfo`).toBeTruthy();
    }
  });
});

describe('the release:mac gates', () => {
  it('the release:mac script and the workflows agree on the gate set', () => {
    expect(JSON.parse(read('package.json')).scripts['release:mac']).toBe('node scripts/release-mac.js');
    const { RELEASE_GATES } = require(path.join(DESKTOP, 'scripts', 'release-mac.js'));
    for (const gate of ['QM_REQUIRE_CLIENT_ENV', 'QM_REQUIRE_NOTARIZATION', 'QM_REQUIRE_MAC_BUNDLE', 'QM_REQUIRE_WHISPER_BUNDLE', 'QM_REQUIRE_BACKDROP']) {
      expect(RELEASE_GATES[gate], gate).toBe('1');
    }
  });
});

describe('an ad-hoc build keeps its TCC grants across rebuilds', () => {
  const SIGN = read('scripts/adhoc-sign.js');

  it('names the designated requirement by identifier, not by cdhash', () => {
    expect(SIGN).toMatch(/designated = \(id\) => `=designated => identifier "\$\{id\}"`/);
    expect(SIGN).toMatch(/APP_ID = 'com\.quickmind\.app'/);
    expect(SIGN).toMatch(/HELPER_ID = 'com\.quickmind\.transcriber'/);
  });

  it('signs the helper, then re-seals the app WITHOUT --deep', () => {
    const helperAt = SIGN.indexOf("'-i', HELPER_ID");
    const appAt = SIGN.indexOf("'-i', appId");
    expect(helperAt).toBeGreaterThan(-1);
    expect(appAt).toBeGreaterThan(helperAt);
    const signingAfterHelper = SIGN.slice(helperAt, SIGN.indexOf("'--verify'"));
    expect(signingAfterHelper.includes("'--deep'"), 'no --deep SIGN pass after the helper is signed')
      .toBe(false);
  });

  it('prints the requirement it actually produced', () => {
    expect(SIGN).toMatch(/readRequirement\(appPath\)/);
    expect(SIGN).toMatch(/\['-d', '-r-', target\]/);
  });
});

describe('the native transcriber survives its own authorization callback', () => {
  it('requestAuthorization completion handlers are @Sendable', () => {
    const swift = read('native/mac-transcriber/Sources/QuickMindTranscriber/Main.swift');
    const calls = swift.match(/SFSpeechRecognizer\.requestAuthorization \{[^\n]*/g) || [];
    expect(calls.length, 'both the --request-auth and the startup call').toBe(2);
    for (const c of calls) expect(c, `not @Sendable: ${c}`).toMatch(/\{ @Sendable /);
  });
});
