import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

/**
 * SETTINGS SHOWS WHAT IS INSTALLED, AND ONE CONTROL FOR UPDATING IT.
 *
 * The footer carries the version (and the build commit when the build has
 * one), and a button whose face is the updater's state: check, up to date,
 * update available, downloading, restart. It reads the state the updater
 * already holds, so an update found before Settings opened is shown at once.
 */

describe('the footer', () => {
  it('exists at the end of the settings panel with the version and the update button', () => {
    const html = read('overlay.html');
    const footer = html.indexOf('class="qm-settings__footer"');
    expect(footer).toBeGreaterThan(html.indexOf('id="qmPanelGeneral"'));
    expect(html).toContain('id="qmAppVersion"');
    expect(html).toContain('id="qmUpdateBtn"');
  });

  it('the version comes from the main process: app version, short commit, packaged flag', () => {
    expect(read('ipc/settings.js')).toContain('ipcMain.handle("get-app-version", () => ({');
    expect(read('ipc/settings.js')).toContain("commit: (process.env.BUILD_COMMIT || '').slice(0, 7) || null,");
    expect(read('preload.js')).toContain('getAppVersion:     () => ipcRenderer.invoke("get-app-version")');
    expect(read('preload.js')).toContain('onUpdateNone:      (cb) => ipcRenderer.on("update:none",       (_, d) => cb(d))');
  });

  it('the button face follows the updater: check → up to date / available → downloading → restart', () => {
    const js = read('src/overlay/settings.js');
    for (const face of ["'Checking…'", "'Up to date'", "`Update available${_upd.version ? ` — ${_upd.version}` : ''}`", "'Installs automatically · Restart now'"]) {
      expect(js).toContain(face);
    }
    // Downloading fills the button (update-button-fills.test.js).
    expect(js).toContain("case 'downloading': return paintDownloading(btn, _upd.percent, _UPD_ICON.down);");
    expect(read('src/overlay/update-button.js')).toContain('label.textContent = `Downloading ${pct}%`;');
    expect(js).toContain("if (_upd.state === 'available') {");
    expect(js).toContain("window.electronAPI.downloadUpdate()");
    expect(js).toContain("if (_upd.state === 'downloaded') {\n      const r = await window.electronAPI.installUpdate();");
    expect(js).toContain("window.electronAPI?.onUpdateNone?.(() => _setUpdate({ state: 'none' }));");
    // opening Settings after the updater already found something shows it at once
    expect(js).toContain("window.electronAPI.getUpdateState()");
  });

  it('a build with no feed manifest (the unsigned Mac build) offers the website download, not an error', () => {
    const upd = read('ipc/updater.js');
    expect(upd).toContain("const MANUAL_URL = process.platform === 'darwin' ? 'https://tryquickmind.com/download/mac' : 'https://tryquickmind.com/download/windows';");
    // QuickMind's own app only: a company's app is never sent to QuickMind's
    // download page (company-feed.test.js runs both).
    expect(upd).toContain('const manualUrl = company ? null : MANUAL_URL;');
    expect(upd).toContain("catch (e) { return { ok: false, error: e.message, manual: !!manualUrl && _manualReason(e.message), url: manualUrl }; }");
    expect(upd).toContain("if (manualUrl && !downloading && _manualReason(err?.message)) _send('update:manual', { url: manualUrl, reason: err?.message || '' });");
    const js = read('src/overlay/settings.js');
    expect(js).toContain("case 'manual':      return set('is-available', 'down', 'Get the latest', 'This build updates from tryquickmind.com');");
    expect(js).toContain("if (_upd.url || !_isCompanyApp()) await window.electronAPI.openExternalUrl(_upd.url || 'https://tryquickmind.com/download');");
    expect(js).toContain("if (r.manual) _setUpdate({ state: 'manual', url: r.url, error: r.error || '' });");
    expect(read('preload.js')).toContain('onUpdateManual:    (cb) => ipcRenderer.on("update:manual",     (_, d) => cb(d))');
  });

  it('a dev run answers the check cleanly (no "No handler registered" in the main log) and the footer reads it as unavailable', () => {
    const upd = read('ipc/updater.js');
    // A company build without a feed of its own (ADR 0037) takes the same
    // branch, with its own reason; so does a company feed that cannot be set.
    expect(upd).toMatch(/if \(!app\.isPackaged \|\| disabled\) \{\s*_registerUnavailable\(disabled \|\| 'a development run has no updater'\);\s*return;/);
    const none = upd.slice(upd.indexOf('function _registerUnavailable(why) {'), upd.indexOf('\n}\n', upd.indexOf('function _registerUnavailable(why) {')));
    for (const ch of ['update:get-state', 'update:check', 'update:download', 'update:install']) expect(none).toContain(`ipcMain.handle('${ch}'`);
    expect(none).toContain('error: `unavailable: ${why}`');
    expect(read('src/overlay/settings.js')).toContain("/No handler|not registered|unavailable/i.test(r.error || '') ? 'unavailable' : 'error'");
  });
});
