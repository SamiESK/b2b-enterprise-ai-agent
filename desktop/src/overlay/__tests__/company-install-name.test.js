import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'fs';
import os from 'os';
import path from 'path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const ROOT = path.resolve(D, '..');
const require_ = createRequire(import.meta.url);
const CB = require_(path.join(D, 'scripts', 'company-build.js'));
const E = require_(path.join(D, 'lib', 'edition.js'));
const DD = require_(path.join(D, 'lib', 'companyDataDir.js'));
const PKG = JSON.parse(readFileSync(path.join(D, 'package.json'), 'utf8'));
const ID = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';

describe('a renamed app installs over the one people have', () => {
  const c = CB.companyConfig(PKG.build, { companyId: ID, name: 'GOFSCO AI Agent', installName: 'GOFSCO' });

  it('the install folder, the program and the updater keep the install name', () => {
    expect(c.productName).toBe('GOFSCO');
    expect(c.extraMetadata.name).toBe('gofsco');
    expect(c.appId).toBe(E.appIdFor(ID));
  });

  it('people see the new name: shortcuts, Installed apps, the Mac app', () => {
    expect(c.nsis.shortcutName).toBe('GOFSCO AI Agent');
    expect(c.nsis.uninstallDisplayName).toBe('GOFSCO AI Agent');
    expect(c.mac.extendInfo.CFBundleDisplayName).toBe('GOFSCO AI Agent');
  });

  it('with no install name, everything is the name, as before', () => {
    const plain = CB.companyConfig(PKG.build, { companyId: ID, name: 'Acme' });
    expect(plain.productName).toBe('Acme');
    expect(plain.nsis.uninstallDisplayName).toBe('Acme');
  });

  it('an install name a folder cannot carry is refused', () => {
    expect(() => CB.companyConfig(PKG.build, { companyId: ID, name: 'Acme', installName: 'a/b' })).toThrow();
  });

  it('the bundled company file carries the data folder, and the app reads it', () => {
    expect(E.parseCompany({ companyId: ID, name: 'GOFSCO AI Agent', dataDir: 'GOFSCO' })).toMatchObject({ name: 'GOFSCO AI Agent', dataDir: 'GOFSCO' });
    expect(E.parseCompany({ companyId: ID, name: 'Acme' }).dataDir).toBeUndefined();
    expect(E.parseCompany({ companyId: ID, name: 'Acme', dataDir: '..' }).dataDir).toBeUndefined();
    expect(E.parseCompany({ companyId: ID, name: 'Acme', dataDir: 'a/../b' }).dataDir).toBe('a..b');
    const src = readFileSync(path.join(D, 'scripts', 'company-build.js'), 'utf8');
    expect(src).toMatch(/name: company\.name, dataDir: installName/);
    expect(readFileSync(path.join(D, 'main.js'), 'utf8')).toMatch(/_ed\.bundled && _ed\.company && _ed\.company\.dataDir[\s\S]{0,200}companyDataDir"\)\.resolve/);
  });

  it('the build workflow passes the install name on every path', () => {
    const wf = readFileSync(path.join(ROOT, '.github', 'workflows', 'apps.yml'), 'utf8');
    expect((wf.match(/company-build\.js [^\n]*--install-name "\$CLIENT_INSTALL_NAME"/g) || []).length).toBe(4);
    expect(wf).toMatch(/CLIENT_INSTALL_NAME: \$\{\{ matrix\.client\.install \|\| matrix\.client\.name \}\}/);
  });
});

describe('the data folder', () => {
  const appData = () => mkdtempSync(path.join(os.tmpdir(), 'appdata-'));
  const put = (dir, file) => { mkdirSync(dir, { recursive: true }); writeFileSync(path.join(dir, file), 'x'); };
  const quiet = () => {};

  it('someone updating from the old name keeps their folder', () => {
    const a = appData();
    put(path.join(a, 'GOFSCO'), 'config.json');
    expect(DD.resolve({ appData: a, name: 'GOFSCO AI Agent', dataDir: 'GOFSCO', log: quiet })).toBe(path.join(a, 'GOFSCO'));
    expect(existsSync(path.join(a, 'GOFSCO AI Agent'))).toBe(false);
  });

  it('someone who only ever ran a build that used the new name has it moved back', () => {
    const a = appData();
    put(path.join(a, 'GOFSCO AI Agent'), 'config.json');
    expect(DD.resolve({ appData: a, name: 'GOFSCO AI Agent', dataDir: 'GOFSCO', log: quiet })).toBe(path.join(a, 'GOFSCO'));
    expect(readdirSync(path.join(a, 'GOFSCO'))).toEqual(['config.json']);
    expect(existsSync(path.join(a, 'GOFSCO AI Agent'))).toBe(false);
  });

  it('with both, the old folder wins and the other is left alone', () => {
    const a = appData();
    put(path.join(a, 'GOFSCO'), 'old.json');
    put(path.join(a, 'GOFSCO AI Agent'), 'new.json');
    expect(DD.resolve({ appData: a, name: 'GOFSCO AI Agent', dataDir: 'GOFSCO', log: quiet })).toBe(path.join(a, 'GOFSCO'));
    expect(existsSync(path.join(a, 'GOFSCO AI Agent', 'new.json'))).toBe(true);
  });

  it('a folder that cannot be moved is used where it is', () => {
    const a = appData();
    put(path.join(a, 'GOFSCO AI Agent'), 'config.json');
    const fsx = { ...require_('fs'), renameSync: () => { throw new Error('in use'); } };
    expect(DD.resolve({ appData: a, name: 'GOFSCO AI Agent', dataDir: 'GOFSCO', fsx, log: quiet })).toBe(path.join(a, 'GOFSCO AI Agent'));
  });

  it('a fresh install, or one never renamed, uses the install name', () => {
    const a = appData();
    expect(DD.resolve({ appData: a, name: 'GOFSCO AI Agent', dataDir: 'GOFSCO', log: quiet })).toBe(path.join(a, 'GOFSCO'));
    expect(DD.resolve({ appData: a, name: 'Acme', dataDir: 'Acme', log: quiet })).toBe(path.join(a, 'Acme'));
  });
});
