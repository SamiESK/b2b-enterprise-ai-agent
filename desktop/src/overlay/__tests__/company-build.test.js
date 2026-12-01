// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import path from 'path';

// ADR 0037: a company's own app is built from QuickMind's, by
// scripts/company-build.js and .github/workflows/apps.yml. It is
// its own app to the OS, and nothing a person sees in it or around it says
// QuickMind. The packaged result was checked by hand (a Linux folder build of
// the generated config opened "Sign in to Acme"); this pins the parts.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const ROOT = path.resolve(D, '..');
const require_ = createRequire(import.meta.url);
const CB = require_(path.join(D, 'scripts', 'company-build.js'));
const E = require_(path.join(D, 'lib', 'edition.js'));
const PKG = JSON.parse(readFileSync(path.join(D, 'package.json'), 'utf8'));
const { companyConfig, withoutMeetingEngine } = CB;
const ID = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';
const read = (...p) => readFileSync(path.join(...p), 'utf8');

describe('a company\'s own app is its own app to the OS', () => {
  it('its id comes from the company id: stable, neutral, a valid bundle id and AppUserModelID', () => {
    const id = E.appIdFor(ID);
    expect(id).toBe('ent.c2b6f1c3e8a4d4f1e9c2b7d5e6f8a9b0c');
    expect(E.appIdFor(ID.toUpperCase())).toBe(id);
    expect(id).toMatch(/^[a-z0-9.]+$/);
    expect(id.length).toBeLessThanOrEqual(128);
    expect(id).not.toMatch(/quick/i);
    expect(() => E.appIdFor('acme')).toThrow();
  });

  it('only a per-company build takes it for its Windows shortcuts and notifications', () => {
    expect(E.appUserModelId({ bundled: true, company: { id: ID } })).toBe(E.appIdFor(ID));
    expect(E.appUserModelId({ bundled: false, company: { id: ID } })).toBe('com.quickmind.app');
    expect(E.appUserModelId({ enterprise: false, company: null, bundled: false })).toBe('com.quickmind.app');
    expect(read(D, 'main.js')).toMatch(/app\.setAppUserModelId\(require\('\.\/lib\/edition'\)\.appUserModelId\(\)\)/);
  });
});

describe('companyConfig: package.json\'s build, as the company\'s app', () => {
  const c = CB.companyConfig(PKG.build, { companyId: ID, name: 'Acme' });

  it('names and identifies it as the company\'s', () => {
    expect(c.productName).toBe('Acme');
    expect(c.appId).toBe(E.appIdFor(ID));
    expect(c.extraMetadata.author).toEqual({ name: 'Acme' }); // the Windows publisher
    expect(c.extraMetadata.name).toBe('acme'); // the install folder's fallback
    expect(c.copyright).toBe('');
    expect(c.nsis.shortcutName).toBe('Acme');
    expect(c.dmg.title).toBe('Acme');
  });

  it('says nothing about QuickMind anywhere a person reads', () => {
    const seen = JSON.stringify({ p: c.productName, cr: c.copyright, em: c.extraMetadata, info: c.mac.extendInfo, dmg: c.dmg.title, sc: c.nsis.shortcutName });
    expect(seen).not.toMatch(/quick\s?mind|quick\s?dot/i);
    expect(c.mac.extendInfo.NSMicrophoneUsageDescription).toMatch(/^Acme uses the microphone/);
    // QuickMind's names the Assistant, which a company's app does not have.
    expect(c.mac.extendInfo.NSAppleEventsUsageDescription).toBe('Acme uses AppleScript to detect the focused app and paste results.');
    // every permission sentence QuickMind's build has, the company's has too,
    // but the two only meetings need (a company's app has none, 2026-11-08)
    expect(Object.keys(c.mac.extendInfo).sort()).toEqual(Object.keys(PKG.build.mac.extendInfo).filter((k) => !CB.MEETING_ONLY_INFO.includes(k)).sort());
  });

  it('takes no quickmind:// links, and updates from its OWN feed: the company\'s folder on QuickMind\'s update host', () => {
    expect(c.protocols).toEqual([]);
    const host = PKG.build.publish.find((p) => p.provider === 'generic').url.replace(/\/+$/, '');
    expect(c.publish).toEqual([{ provider: 'generic', url: `${host}/companies/${ID}/`, channel: 'latest' }]);
    // never QuickMind's own feed (the host's root), which would make it QuickMind
    expect(c.publish[0].url).not.toBe(`${host}/`);
    // the dmg installs; the zip is what macOS's updater downloads
    expect(c.mac.target).toEqual([{ target: 'dmg', arch: ['arm64'] }, { target: 'zip', arch: ['arm64'] }]);
    expect(c.win.target).toEqual(['nsis']);
    // the updater installs only what QuickMind's certificate signed (the same as QuickMind's own)
    expect(c.win.publisherName).toBe(PKG.build.win.publisherName);
  });

  it('a package.json without a feed to put the company\'s under stops the build', () => {
    expect(() => CB.companyConfig({ ...PKG.build, publish: null }, { companyId: ID, name: 'Acme' })).toThrow(/no generic publish feed/);
  });

  it('carries the company file and logo in Resources, where lib/edition.js looks', () => {
    expect(c.extraResources).toEqual([
      ...PKG.build.extraResources,
      { from: 'build/company/company.json', to: 'company.json' },
      { from: 'build/company/company-logo.png', to: 'company-logo.png' },
    ]);
    expect(E.bundledCompanyFile('/R')).toBe(path.join('/R', 'company.json'));
  });

  it('wears the company\'s icons and installer pictures, none of QuickMind\'s', () => {
    expect(c.mac.icon).toBe('build/company/icon-mac.png');
    // Windows: every size drawn at its size, the logo with no tile (company-icon-windows.test.js)
    expect(c.win.icon).toBe('build/company/icon-win.ico');
    expect(c.nsis.installerSidebar).toBe('build/company/installer-sidebar.bmp');
    expect(c.nsis.uninstallerSidebar).toBe('build/company/installer-sidebar.bmp');
    expect(c.nsis.installerHeader).toBe('build/company/installer-header.bmp');
    for (const k of ['installerIcon', 'uninstallerIcon', 'installerHeaderIcon']) expect(c.nsis).not.toHaveProperty(k);
    expect(c.dmg).not.toHaveProperty('icon');
  });

  it('ships its own app icon inside the app, each platform its own (tray, notifications: lib/brand.js appImage, appIco)', () => {
    // (after QuickMind's own resources, the meeting engine left out)
    expect(c.mac.extraResources).toEqual([...withoutMeetingEngine(PKG.build.mac && PKG.build.mac.extraResources), { from: 'build/company/icon-mac.png', to: 'company-icon.png' }]);
    expect(c.win.extraResources).toEqual([
      ...withoutMeetingEngine(PKG.build.win && PKG.build.win.extraResources),
      { from: 'build/company/icon-win.png', to: 'company-icon.png' },
      { from: 'build/company/icon-win.ico', to: 'company-icon.ico' }, // the Windows tray takes it as it is
    ]);
  });

  it('leaves QuickMind\'s own build as it was, and builds into its own folder', () => {
    expect(PKG.build.productName).toBe('QuickMind');
    expect(PKG.build.appId).toBe('com.quickmind.app');
    expect(PKG.build.protocols[0].schemes).toEqual(['quickmind']);
    expect(c.directories.output).toBe('dist-company');
  });

  it('passes electron-builder\'s own schema (which refuses a key it does not know)', async () => {
    const { validateConfig } = require_('app-builder-lib/out/util/config');
    const logger = { log() {}, isEnabled: false, add() {} };
    await validateConfig(c, logger);
    await expect(validateConfig({ ...c, nsis: { ...c.nsis, bogus: 1 } }, logger)).rejects.toThrow(/Invalid configuration/);
  });
});

describe('a company name every platform can carry', () => {
  it('refuses characters that break a file name or the installer script', () => {
    for (const bad of ['Acme/Corp', 'Acme: One', 'Acme "Co"', 'Ac`me', 'Acme$', 'A|B', 'Why?', 'A*B', 'A\\B']) {
      expect(() => CB.buildableCompany({ companyId: ID, name: bad }), bad).toThrow(/Rename the company/);
    }
    expect(() => CB.buildableCompany({ companyId: 'acme', name: 'Acme' })).toThrow(/Not a company/);
  });

  it('takes apostrophes, ampersands and accents, with a plain package name', () => {
    expect(CB.buildableCompany({ companyId: ID, name: "O'Brien & Co" }).name).toBe("O'Brien & Co");
    expect(CB.packageName({ id: ID, name: 'Café Mañana' })).toBe('cafe-manana');
    expect(CB.packageName({ id: ID, name: '日本' })).toBe('app-2b6f1c3e');
  });
});

describe('pictures from the logo', () => {
  const { createCanvas, loadImage } = require_('@napi-rs/canvas');
  const logo = (draw, w = 400, h = 400) => {
    const cv = createCanvas(w, h);
    draw(cv.getContext('2d'), w, h);
    return cv.toBuffer('image/png');
  };

  it('a mark drawn on transparency sits on white; a light one on near black', async () => {
    const dark = await CB.makeArt(logo((x) => { x.fillStyle = '#1d3557'; x.fillRect(100, 100, 200, 200); }));
    expect(dark.plan).toEqual({ background: '#ffffff', inset: 0.16 });
    const light = await CB.makeArt(logo((x) => { x.fillStyle = '#ffffff'; x.fillRect(100, 100, 200, 200); }));
    expect(light.plan).toEqual({ background: '#16181d', inset: 0.16 });
  });

  it('a square logo with its own background fills the tile; another shape sits on its colour', async () => {
    const square = await CB.makeArt(logo((x, w, h) => { x.fillStyle = '#3366ff'; x.fillRect(0, 0, w, h); }));
    expect(square.plan).toEqual({ background: '#3366ff', inset: 0 });
    const wide = await CB.makeArt(logo((x, w, h) => { x.fillStyle = '#0b3d2e'; x.fillRect(0, 0, w, h); }, 900, 300));
    expect(wide.plan).toEqual({ background: '#0b3d2e', inset: 0.08 });
  });

  it('makes every picture the config names, at the sizes each platform wants', async () => {
    const { files } = await CB.makeArt(logo((x) => { x.fillStyle = '#e4572e'; x.fillRect(50, 50, 300, 300); }));
    expect((await loadImage(files['icon-mac.png'])).width).toBe(1024);
    expect((await loadImage(files['icon-win.png'])).width).toBe(512); // notifications, lists
    expect(require_(path.join(D, 'scripts', 'ico.js')).readIco(files['icon-win.ico']).map((f) => f.size)).toEqual(CB.WIN_ICO_SIZES);
    const side = files['installer-sidebar.bmp'];
    expect([side.toString('ascii', 0, 2), side.readInt32LE(18), side.readInt32LE(22), side.readUInt16LE(28)]).toEqual(['BM', 164, 314, 24]);
    const head = files['installer-header.bmp'];
    expect([head.readInt32LE(18), head.readInt32LE(22)]).toEqual([150, 57]);
    const c = CB.companyConfig(PKG.build, { companyId: ID, name: 'Acme' });
    for (const p of [c.mac.icon, c.win.icon, c.nsis.installerSidebar, c.nsis.installerHeader]) {
      expect(Object.keys(files)).toContain(path.basename(p));
    }
  });

  it('a BMP is bottom-up BGR, as NSIS reads it', () => {
    const px = new Uint8ClampedArray([255, 0, 0, 255, /* top: red */ 0, 0, 255, 255 /* bottom: blue */]);
    const b = CB.bmp24(px, 1, 2);
    expect([b[54], b[55], b[56]]).toEqual([255, 0, 0]); // bottom row first: blue as B,G,R
    expect([b[58], b[59], b[60]]).toEqual([0, 0, 255]); // then red
  });
});

describe('fetchCompany: the name and logo the License Manager set', () => {
  it('reads the brand, then the logo at its hash', async () => {
    const calls = [];
    const fake = async (url) => {
      calls.push(url);
      if (url.endsWith('/brand')) return { ok: true, status: 200, json: async () => ({ id: ID, name: 'Acme', logoHash: 'abc' }) };
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer };
    };
    const r = await CB.fetchCompany('https://api.example.com/', ID, fake);
    expect(calls).toEqual([
      `https://api.example.com/api/enterprise/companies/${ID}/brand`,
      `https://api.example.com/api/enterprise/companies/${ID}/logo?v=abc`,
    ]);
    expect(r).toMatchObject({ companyId: ID, name: 'Acme' });
    expect([...r.logo]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('stops and says what to do when the company or its logo is missing', async () => {
    await expect(CB.fetchCompany('https://x', ID, async () => ({ ok: false, status: 404 }))).rejects.toThrow(/License Manager/);
    const noLogo = async (url) => (url.endsWith('/brand')
      ? { ok: true, status: 200, json: async () => ({ id: ID, name: 'Acme' }) }
      : { ok: false, status: 404 });
    await expect(CB.fetchCompany('https://x', ID, noLogo)).rejects.toThrow(/no logo yet/);
  });

  it('reads the server\'s public brand and logo routes', () => {
    const r = read(ROOT, 'server', 'routes', 'enterprise.js');
    expect(r).toMatch(/router\.get\('\/companies\/:id\/brand'/);
    expect(r).toMatch(/router\.get\('\/companies\/:id\/logo'/);
  });
});

describe('the build, and the app around it', () => {
  it('build:mac and build:win end in electron-builder, so the workflow\'s --config lands on it', () => {
    expect(PKG.scripts['build:mac']).toMatch(/electron-builder --mac --arm64$/);
    expect(PKG.scripts['build:win']).toMatch(/electron-builder --win$/);
  });

  // A company's app has no meetings (2026-11-08, lib/companyFeatures.js): its
  // build is QuickMind's, step for step, without staging the meeting engine.
  it('a company\'s build is QuickMind\'s without staging the meeting engine', () => {
    const drop = (cmd) => cmd.split(' && ').filter((s) => !/^npm run stage:(whisper|mac)$/.test(s)).join(' && ');
    expect(PKG.scripts['build:mac:company']).toBe(drop(PKG.scripts['build:mac']));
    expect(PKG.scripts['build:win:company']).toBe(drop(PKG.scripts['build:win']));
    for (const k of ['build:mac:company', 'build:win:company']) expect(PKG.scripts[k]).not.toMatch(/stage:(whisper|mac)/);
    // ...and QuickMind's own still stages it.
    expect(PKG.scripts['build:mac']).toContain('npm run stage:mac && npm run stage:whisper');
    expect(PKG.scripts['build:win']).toContain('npm run stage:whisper');
  });

  it('a company\'s package leaves the meeting engine out, and its Info.plist asks for nothing meetings needed', () => {
    const c = companyConfig(PKG.build, { companyId: ID, name: 'Acme' });
    const to = (list) => list.map((r) => (typeof r === 'string' ? r : r.to));
    for (const list of [c.extraResources, c.mac.extraResources, c.win.extraResources]) {
      for (const gone of ['whisper-transcriber', 'whisper-models', 'mac-transcriber']) expect(to(list)).not.toContain(gone);
    }
    // what else ships is still there
    expect(to(c.mac.extraResources)).toEqual(['7za', 'company-icon.png']);
    expect(to(c.win.extraResources)).toEqual(['QuickMindUIA.exe', 'company-icon.png', 'company-icon.ico']);
    const info = c.mac.extendInfo;
    expect(info.NSSpeechRecognitionUsageDescription).toBeUndefined();
    expect(info.NSAudioCaptureUsageDescription).toBeUndefined();
    expect(info.NSScreenRecordingUsageDescription).toBe('Acme captures your screen to provide context-aware AI responses about what you\'re looking at.');
    expect(info.NSMicrophoneUsageDescription).toBe('Acme uses the microphone for voice commands and dictation.');
    expect(JSON.stringify(info)).not.toMatch(/meeting/i);
    // QuickMind's own build keeps all of it.
    expect(to(PKG.build.mac.extraResources)).toEqual(expect.arrayContaining(['mac-transcriber', 'whisper-transcriber', 'whisper-models']));
    expect(to(PKG.build.win.extraResources)).toEqual(expect.arrayContaining(['whisper-transcriber', 'whisper-models']));
    expect(PKG.build.mac.extendInfo.NSSpeechRecognitionUsageDescription).toBeTruthy();
  });

  it('withoutMeetingEngine knows an entry by where it lands, in either spelling', () => {
    expect(withoutMeetingEngine([
      { from: 'a', to: 'whisper-models' }, { from: 'b', to: './whisper-transcriber/' }, 'build/x/mac-transcriber',
      { from: 'c', to: 'company.json' }, 'icons/keep.png',
    ])).toEqual([{ from: 'c', to: 'company.json' }, 'icons/keep.png']);
    expect(withoutMeetingEngine(undefined)).toEqual([]);
  });

  it('the workflow prepares the company, builds with its config, keeps the files with the run and publishes to its own feed only', () => {
    const wf = read(ROOT, '.github', 'workflows', 'apps.yml');
    expect(wf).toMatch(/workflow_dispatch:/);
    // The client comes from a dropdown of the clients/ folders (scripts/clients.js, tests/clients.test.js).
    expect(wf).toMatch(/client:\n\s*description:[^\n]*\n\s*required: true\n\s*type: choice/);
    // Each job (Windows + Mac) prepares the company with company-build.js. An
    // on-prem build bakes name + logo from committed files (the runner cannot
    // reach a private server); both jobs must have that path — the Mac one was
    // missed once. The plain --api fallback is still there for a reachable server.
    expect((wf.match(/--name "\$CLIENT_NAME" --logo "\$GITHUB_WORKSPACE\/\$CLIENT_LOGO"/g) || []).length).toBe(2);
    expect((wf.match(/node scripts\/company-build\.js --company "\$COMPANY_ID" --api "\$API_BASE_URL"/g) || []).length).toBe(2);
    expect(wf).toMatch(/npm run build:win:company -- --config build\/company\/electron-builder\.json/);
    expect(wf).toMatch(/npm run build:mac:company -- --config build\/company\/electron-builder\.json/);
    // no meeting engine staged, cached or required, and each job checks the package has none
    expect(wf).not.toMatch(/QM_REQUIRE_WHISPER_BUNDLE|QM_REQUIRE_MAC_BUNDLE|whisper-stage|mac-stage/);
    expect((wf.match(/name: Verify the meeting engine is not in the package/g) || []).length).toBe(2);
    expect(wf).toMatch(/QM_REQUIRE_SIGNING: '1'/);
    expect(wf).toMatch(/QM_REQUIRE_NOTARIZATION: '1'/);
    expect((wf.match(/actions\/upload-artifact@[0-9a-f]{40}/g) || []).length).toBe(2);
    // EVERY write and delete in the bucket lands in the company's folder, never
    // at the root (QuickMind's own feed) or anywhere else.
    const s3 = wf.split('\n').filter((l) => /\baws s3 (cp|rm)\b/.test(l));
    expect(s3.length).toBeGreaterThanOrEqual(8);
    for (const l of s3) expect(l, l).toMatch(/"\$DEST\/[^"]*"/);
    expect(wf).not.toMatch(/s3:\/\/quickmind-updates\/(latest|download|[^$c])/);
    expect((wf.match(/DEST="s3:\/\/quickmind-updates\/\$FOLDER"/g) || []).length).toBe(2);
    // the folder is lib/companyFeed.js's, checked again in the shell
    expect((wf.match(/FOLDER=\$\(node -p "require\('\.\.\/build\/company\/feed\.json'\)\.folder"\)/g) || []).length).toBe(2);
    expect((wf.match(/case "\$FOLDER" in companies\/\?{8}-\?{4}-\?{4}-\?{4}-\?{12}\) ;; \*\) echo "::error::Not a company folder/g) || []).length).toBe(2);
    // the manifest goes last, after the files it names
    for (const [job, file] of [['windows', 'latest.yml'], ['mac', 'latest-mac.yml']]) {
      const at = wf.indexOf(`  ${job}:`);
      const body = wf.slice(at, job === 'windows' ? wf.indexOf('\n  mac:') : undefined);
      const lastCp = body.lastIndexOf('aws s3 cp ');
      expect(body.slice(lastCp, body.indexOf('\n', lastCp)), job).toContain(`aws s3 cp ${file} "$DEST/${file}"`);
    }
    // the Windows installer is signed by the publisher the updater accepts
    expect(wf).toMatch(/if \(\$isig\.SignerCertificate\.Subject -notmatch 'CN=Sami Eskirjeh'\)/);
    // Inputs and the company's name reach a shell only through env, never pasted into a script.
    expect(wf).not.toMatch(/run:[^\n]*\$\{\{\s*inputs\./);
    const named = wf.split('\n').filter((l) => l.includes('steps.company.outputs.name'));
    expect(named.length).toBeGreaterThan(0);
    for (const l of named) expect(l).toMatch(/^\s*(name|COMPANY_NAME):/);
  });

  it('the installer closes the app it installs, by its own executable', () => {
    const nsh = read(D, 'build', 'installer.nsh');
    expect(nsh).toMatch(/nsExec::ExecToLog `"\$SYSDIR\\cmd\.exe" \/c taskkill \/f \/im "\$\{APP_EXECUTABLE_FILENAME\}"/);
    expect(nsh).not.toMatch(/taskkill[^\n]*QuickMind\.exe/);
  });

  it('a company\'s app leaves QuickMind\'s links, Services entry and browser-extension host alone', () => {
    const m = read(D, 'main.js');
    expect(m).toMatch(/if \(brand\.isEnterprise\(\)\) \{\s*console\.log\('\[protocol\] a company/);
    expect(m).toMatch(/if \(process\.platform === 'darwin' && !brand\.isEnterprise\(\)\) \{\s*try \{\s*const r = require\('\.\/lib\/askService'\)/);
    expect(m).toMatch(/if \(!brand\.isEnterprise\(\)\) \{\s*try \{ require\('\.\/lib\/extensionBridge'\)\.init\(\)/);
  });

  it('an ad-hoc signed company build seals with its own id, not QuickMind\'s', () => {
    const s = read(D, 'scripts', 'adhoc-sign.js');
    expect(s).toMatch(/const appId = \(packager && packager\.appInfo && packager\.appInfo\.id\) \|\| APP_ID;/);
    expect(s).toMatch(/'-i', appId,\s*'-r', designated\(appId\)/);
  });

  it('what the build writes stays out of git', () => {
    const gi = read(ROOT, '.gitignore');
    expect(gi).toMatch(/^\/desktop\/build\/company\/$/m);
    expect(gi).toMatch(/^\/desktop\/dist-company\/$/m);
  });
});
