import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';
import { createRequire as __cr } from 'module';
const { ships, shipsPattern } = __cr(import.meta.url)('./fixtures/shipped.js');

const require = createRequire(import.meta.url);

// ── THE SILENT-SKIP GUARDS ───────────────────────────────────────────────────
//
// Four build steps are DELIBERATELY optional so a developer without the
// toolchain/credentials can still run a local build: Windows signing, the Swift
// mac transcriber, the bundled whisper model, and macOS notarization. Each one
// degrades quietly by design — and that is exactly how an UNSIGNED Windows
// installer once shipped to the update feed and was only caught in the field
// ("why is this all saying leaving quickmind setup unsigned?").
//
// So every optional step must carry an opt-in QM_REQUIRE_* switch that makes a
// missing prerequisite FATAL, and a release build sets them. This test pins the
// set: adding a fifth optional step without a guard should fail here.
//
// macOS notarization is the one that matters most and was the last to get a
// guard: an un-notarized .app is not "signed with a warning" like Windows —
// Gatekeeper hard-blocks it on every Mac except the one that built it, and
// electron-updater cannot deliver updates to it (docs/adr/0005).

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
      // The guard must actually ABORT — a log line that says "required" while
      // the build sails on is the bug, not the fix.
      expect(
        /throw new Error|process\.exit\(1\)|die\(/.test(src),
        `${g.file} must abort (throw / exit(1) / die) when ${g.env}=1`,
      ).toBe(true);
    });
  }

  it('the default (unset) path still degrades quietly, so local builds work', () => {
    // The whole point of the switch is that it is OPT-IN: an unset guard must
    // leave the old warn-and-continue behavior intact, or every contributor
    // without an Apple/Azure account is blocked from building at all.
    const notarize = read('scripts/notarize.js');
    expect(notarize).toMatch(/console\.log\(.\[notarize\] Skipping/);
    expect(notarize).toMatch(/QM_REQUIRE_NOTARIZATION === '1'/);
    // …and it must still say WHY the skip matters, so an accidental unsigned
    // build is at least legible in the build log.
    expect(notarize).toMatch(/Gatekeeper|auto-update/i);
  });

  it('notarization is wired as the afterSign hook, with hardened runtime + entitlements', () => {
    // Notarization only runs if electron-builder calls it, and Apple only
    // accepts a hardened-runtime, entitled, signed app. These four facts are
    // one unit — any one missing makes the other three pointless.
    const pkg = JSON.parse(read('package.json'));
    const mac = pkg.build && pkg.build.mac;
    expect(pkg.build.afterSign).toBe('scripts/notarize.js');
    expect(mac.hardenedRuntime).toBe(true);
    expect(mac.entitlements).toBeTruthy();
    expect(mac.entitlementsInherit).toBeTruthy();
    // The entitlements file has to exist on disk — a dangling path fails the
    // build late, after the long compile.
    expect(() => read(mac.entitlements)).not.toThrow();
  });

  it('electron-builder leaves notarization to the afterSign hook', () => {
    // electron-builder 24 notarizes on its own whenever APPLE_ID is set, and
    // wants APPLE_APP_SPECIFIC_PASSWORD, a name nothing here sets. The first
    // signed CI build (run 1033) signed the app and then died on that, before
    // scripts/notarize.js ran. With it on, a fixed name would notarize twice.
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.build.mac.notarize).toBe(false);
  });

  // ── THE ALLOWLIST IS THE TRAP ──────────────────────────────────────────────
  // `build.files` is an explicit allowlist, so a runtime asset that isn't listed
  // 404s ONLY in the packaged app — it works perfectly in dev right up to the
  // moment a user installs it. anchor-overlay.html already shipped this way.
  // Every entry below is read from disk at runtime by the main process.
  describe('build.files covers what the main process reads at runtime', () => {
    // build.files globs, and the app's own .js through build/scrambled.
    const covered = (p) => ships(p);

    it('extension/ — deployed on every darwin boot (lib/extensionBridge.js)', () => {
      // _deployExtensionCopy() reads these unconditionally on macOS; a miss is
      // swallowed by a catch, leaving the user an empty "Load unpacked" folder.
      for (const f of ['extension/manifest.json', 'extension/background.js']) {
        expect(covered(f), `${f} is not matched by any build.files glob`).toBe(true);
      }
    });

    it('scripts/qm-native-host.js — the darwin native-messaging host', () => {
      // _registerHost() writes this into userData at boot. Missing ⇒ the browser
      // extension never gets a host, and Chrome page-text reads return null.
      expect(covered('scripts/qm-native-host.js')).toBe(true);
      // …but the rest of scripts/ must NOT ship (signing + staging tooling).
      expect(covered('scripts/sign-windows.js')).toBe(false);
      expect(covered('scripts/notarize.js')).toBe(false);
    });

    // ── EVERY SERVER MODULE THE MAIN PROCESS LOADS IS STAGED AND PACKAGED ──
    // ipc/auth.js requires server modules through `_serverRequire`, which
    // swallows MODULE_NOT_FOUND into an empty object so a missing OPTIONAL
    // module degrades one feature. mfa.js is not optional: every sign-in
    // completion calls its gate, and when two-step shipped nobody added it to
    // stage-server.js or build.files. 1.0.1020 then logged
    //   [AUTH] server module 'mfa' unavailable (MODULE_NOT_FOUND)
    // at boot, exchanged the Google code successfully, and threw
    // "hasVerifiedFactor is not a function" — an app that could not sign in
    // by any method, from a green build. This cross-checks the three lists.
    it('every server module ipc/auth.js and main.js load is in stage-server.js AND build.files', () => {
      // ipc/pill.js too: the dictation fast path loads styleContext and
      // dictationCues, and a missing one there throws at app start.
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
      // And the staged file exists at the source it is copied from.
      for (const mod of used) {
        expect(() => readFileSync(path.resolve(DESKTOP, '..', 'server', `${mod}.js`))).not.toThrow();
      }
    });

    it('the staged server trio, and nothing that drags server config in', () => {
      for (const f of ['server/apiClient.js', 'server/auth.js', 'server/fileGenerator.js']) {
        expect(covered(f), `${f} missing`).toBe(true);
      }
      // fileGenerator's logger require is OPTIONAL precisely so the client does
      // not ship the server's config surface — see server/fileGenerator.js.
      const fg = readFileSync(path.resolve(DESKTOP, '..', 'server', 'fileGenerator.js'), 'utf8');
      expect(fg).toMatch(/try \{ logger = require\('\.\/logger'\); \} catch \{ logger = console; \}/);
      expect(covered('server/config.js')).toBe(false);
    });
  });

  it('the quickmind:// scheme is declared, or the OAuth fallback is dead when packaged', () => {
    // app.setAsDefaultProtocolClient cannot register a scheme LaunchServices
    // does not see in the bundle. Without this, open-url never fires in a
    // packaged mac build and the custom-scheme OAuth fallback (the safety net
    // for when the loopback redirect is blocked) silently never works.
    const protocols = JSON.parse(read('package.json')).build.protocols;
    expect(protocols, 'build.protocols missing').toBeTruthy();
    expect(protocols.some((p) => (p.schemes || []).includes('quickmind'))).toBe(true);
  });

  it('macOS declares a usage description for every permission the app requests', () => {
    // A hardened-runtime app that calls AppleScript WITHOUT
    // NSAppleEventsUsageDescription is killed by the OS on the first call —
    // the crashiest of these, and this app automates System Events on the
    // paste path, so it would hit it on first use.
    const info = JSON.parse(read('package.json')).build.mac.extendInfo || {};
    for (const key of [
      'NSMicrophoneUsageDescription',
      'NSAppleEventsUsageDescription',
      'NSAccessibilityUsageDescription',
      'NSScreenRecordingUsageDescription',
      // The meeting's far-end channel: Apple's on-device engine (the Swift
      // helper, spawned from — and TCC-attributed to — this app) and Chromium's
      // loopback capture both record the Mac's audio output. macOS 15 gates
      // system-audio capture under its own usage key.
      'NSAudioCaptureUsageDescription',
      // Apple's SpeechAnalyzer engine is TCC-gated; the helper carries its own
      // copy, but the responsible app must have one too.
      'NSSpeechRecognitionUsageDescription',
    ]) {
      expect(info[key], `${key} missing from build.mac.extendInfo`).toBeTruthy();
    }
  });
});

// ── THE CI PATH SHIPS WHAT release:mac SHIPS ─────────────────────────────────
//
// `npm run release:mac` sets five gates on a developer's Mac. A workflow that
// forgets one gate ships the silent degradation the gate exists for
// (release-mac.test.js holds apps.yml's Mac job to the company gate set).
describe('the release:mac gates', () => {
  // release:mac is scripts/release-mac.js (2026-11-04), whose gates are listed
  // once for QuickMind's app and a company's (release-mac.test.js holds them
  // to apps.yml's Mac job).
  it('the release:mac script and the workflows agree on the gate set', () => {
    expect(JSON.parse(read('package.json')).scripts['release:mac']).toBe('node scripts/release-mac.js');
    const { RELEASE_GATES } = require(path.join(DESKTOP, 'scripts', 'release-mac.js'));
    for (const gate of ['QM_REQUIRE_CLIENT_ENV', 'QM_REQUIRE_NOTARIZATION', 'QM_REQUIRE_MAC_BUNDLE', 'QM_REQUIRE_WHISPER_BUNDLE', 'QM_REQUIRE_BACKDROP']) {
      expect(RELEASE_GATES[gate], gate).toBe('1');
    }
  });
});

// ── THE GRANT MUST OUTLIVE THE BUILD ─────────────────────────────────────────
//
// "The permission is always showing required, and I already gave permissions."
// System Settings showed QuickMind switched ON; the app read `denied`; every
// rebuild produced another dead row.
//
// TCC keys a grant to the code's DESIGNATED REQUIREMENT. Ad-hoc code has no team
// to name, so codesign writes `designated => cdhash H"…"` — the hash of the
// build. One recompiled byte and the grant no longer matches anything. Naming
// the requirement by identifier makes it survive, which is what a Developer ID
// signature gets for free (and why release builds never had this).
describe('an ad-hoc build keeps its TCC grants across rebuilds', () => {
  const SIGN = read('scripts/adhoc-sign.js');

  it('names the designated requirement by identifier, not by cdhash', () => {
    expect(SIGN).toMatch(/designated = \(id\) => `=designated => identifier "\$\{id\}"`/);
    expect(SIGN).toMatch(/APP_ID = 'com\.quickmind\.app'/);
    expect(SIGN).toMatch(/HELPER_ID = 'com\.quickmind\.transcriber'/);
  });

  it('signs the helper, then re-seals the app WITHOUT --deep', () => {
    // Order is the whole trick: --deep first (one coherent seal), then the
    // helper (its own identity + requirement), then the outer app to re-seal
    // the resources the helper edit invalidated. A second --deep here would
    // overwrite the requirement just written on the helper with a cdhash one.
    const helperAt = SIGN.indexOf("'-i', HELPER_ID");
    const appAt = SIGN.indexOf("'-i', appId");
    expect(helperAt).toBeGreaterThan(-1);
    expect(appAt).toBeGreaterThan(helperAt);
    const signingAfterHelper = SIGN.slice(helperAt, SIGN.indexOf("'--verify'"));
    expect(signingAfterHelper.includes("'--deep'"), 'no --deep SIGN pass after the helper is signed')
      .toBe(false);
  });

  it('prints the requirement it actually produced', () => {
    // The failure mode is silent: a cdhash requirement signs, verifies and runs
    // exactly like a good one — it only fails days later, on the next build.
    expect(SIGN).toMatch(/readRequirement\(appPath\)/);
    expect(SIGN).toMatch(/\['-d', '-r-', target\]/);
  });
});

// ── THE HELPER THAT NEVER RAN ────────────────────────────────────────────────
describe('the native transcriber survives its own authorization callback', () => {
  it('requestAuthorization completion handlers are @Sendable', () => {
    // main() on a @main type is MainActor-isolated, and requestAuthorization's
    // handler is an Obj-C block imported without @Sendable — so Swift 6 inferred
    // it MainActor-isolated and compiled in a main-queue precondition. TCC calls
    // back on com.apple.root.default-qos: SIGTRAP in _dispatch_assert_queue_fail
    // ~50ms after every spawn. Every meeting silently fell back to whisper and
    // SpeechAnalyzer had never once run.
    const swift = read('native/mac-transcriber/Sources/QuickMindTranscriber/Main.swift');
    const calls = swift.match(/SFSpeechRecognizer\.requestAuthorization \{[^\n]*/g) || [];
    expect(calls.length, 'both the --request-auth and the startup call').toBe(2);
    for (const c of calls) expect(c, `not @Sendable: ${c}`).toMatch(/\{ @Sendable /);
  });
});
