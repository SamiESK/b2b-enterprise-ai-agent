import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { addDriveButton, drivePayload, driveErrorText, BYTES_IN_REQUEST_MAX } from '../../shared/drive-save.js';
import { actionCard } from '../../shared/action-cards.js';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');

describe('what gets saved', () => {
  it('the bytes when the card has them (exactly what Download saves), else the spec', () => {
    expect(drivePayload({ filename: 'a.pdf', mime: 'application/pdf', base64: 'QUJD', spec: { type: 'pdf' } }))
      .toEqual({ filename: 'a.pdf', mime: 'application/pdf', base64: 'QUJD' });
    expect(drivePayload({ spec: { type: 'pdf', filename: 'b.pdf' } })).toEqual({ spec: { type: 'pdf', filename: 'b.pdf' } });
    expect(drivePayload(null)).toBeNull();
  });

  it('a file too big for one request goes as its spec; without a spec, as bytes', () => {
    expect(BYTES_IN_REQUEST_MAX).toBe(24 * 1024 * 1024);
    const big = 'A'.repeat(BYTES_IN_REQUEST_MAX + 4);
    expect(drivePayload({ filename: 'Trip.pdf', mime: 'application/pdf', base64: big, spec: { type: 'pdf', filename: 'Trip.pdf' } }))
      .toEqual({ spec: { type: 'pdf', filename: 'Trip.pdf' } });
    expect(drivePayload({ filename: 'Trip.pdf', mime: 'application/pdf', base64: 'QUJD', spec: { type: 'pdf' } }).base64).toBe('QUJD');
    expect(drivePayload({ filename: 'x.pdf', base64: big }).base64).toBe(big);
  });

  it('the two fixable failures name the fix', () => {
    expect(driveErrorText({ code: 'google_not_connected' })).toMatch(/Connect Google in Settings/);
    expect(driveErrorText({ code: 'google_reconnect' })).toMatch(/Reconnect Google/);
    expect(driveErrorText({ error: 'boom' })).toMatch(/boom/);
  });
});

describe('the button', () => {
  const mkCard = () => actionCard({ kind: 'file', title: 'Q3.pdf', sub: ['PDF'] });

  it('saves the card\'s live file, then becomes Open in Drive', async () => {
    const card = mkCard();
    card._driveFile = { spec: { type: 'pdf' } };
    const api = { saveToDrive: vi.fn(async () => ({ ok: true, link: 'https://drive.google.com/file/d/x/view' })), openExternalUrl: vi.fn() };
    const btn = addDriveButton(card, api, () => {});
    card._driveFile = { filename: 'Q3.pdf', mime: 'application/pdf', base64: 'QUJD' };
    btn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(api.saveToDrive).toHaveBeenCalledWith({ filename: 'Q3.pdf', mime: 'application/pdf', base64: 'QUJD' });
    expect(btn.textContent).toMatch(/Open in Drive/);
    btn.click();
    expect(api.openExternalUrl).toHaveBeenCalledWith('https://drive.google.com/file/d/x/view');
  });

  it('when the grant lacks the permission, the button itself becomes Reconnect Google', async () => {
    const card = mkCard();
    card._driveFile = { spec: { type: 'pdf' } };
    const api = { saveToDrive: async () => ({ ok: false, code: 'google_reconnect' }), connectIntegration: vi.fn(async () => ({})) };
    const btn = addDriveButton(card, api, () => {});
    btn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(btn.textContent).toMatch(/Reconnect Google/);
    btn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(api.connectIntegration).toHaveBeenCalledWith('google');
  });

  it('it is the real Google Drive mark, not a line icon', async () => {
    const { DRIVE_ICON } = await import('../../shared/drive-save.js');
    for (const c of ['#0066da', '#00ac47', '#ea4335', '#00832d', '#2684fc', '#ffba00']) expect(DRIVE_ICON).toContain(c);
    expect(DRIVE_ICON).not.toMatch(/stroke="currentColor"/);
  });

  it('a save that went through with a note shows the note (#223)', async () => {
    const card = mkCard();
    card._driveFile = { spec: { type: 'pdf' } };
    const onError = vi.fn();
    const btn = addDriveButton(card, { saveToDrive: async () => ({ ok: true, link: 'https://drive.google.com/x', note: 'The company brand could not be loaded just now.' }) }, onError);
    btn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(btn.textContent).toMatch(/Open in Drive/);
    expect(onError).toHaveBeenCalledWith('The company brand could not be loaded just now.');
  });

  it('a failure resets the button and tells the user', async () => {
    const card = mkCard();
    card._driveFile = { spec: { type: 'pdf' } };
    const onError = vi.fn();
    const btn = addDriveButton(card, { saveToDrive: async () => ({ ok: false, code: 'google_reconnect' }) }, onError);
    btn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(btn.textContent).toMatch(/Save to Drive/);
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(/Reconnect Google/));
  });
});

describe('the file card sits under the reply, not above it (main window)', () => {
  const o = read('src/overlay/ipc-handlers.js');
  it('the "Generating file" card and the finished card go after the text', () => {
    expect(o).toMatch(/r\.action\('w3', \{ state: 'run', kind: 'file'/);
    expect(o).toMatch(/_bub\.parentElement\.insertBefore\(card, _bub\.nextSibling\)/);
  });
  it('a reopened chat appends the file card after the bubble', () => {
    const i = o.indexOf('aiDiv.appendChild(bubble);\n        if (_histFileCard) aiDiv.appendChild(_histFileCard);');
    expect(i).toBeGreaterThan(0);
  });
});

describe('wiring', () => {
  it('both file cards carry the button', () => {
    const strip = read('src/strip/conv-renderer.js');
    expect(strip).toMatch(/card\._driveFile = file;\n\s*addDriveButton\(card, window\.stripAPI/);
    const overlay = read('src/overlay/ipc-handlers.js');
    expect(overlay).toMatch(/addDriveButton\(card, window\.electronAPI/);
    expect(overlay).toMatch(/existing\._driveFile = file;/);
  });

  it('both windows can call it; main forwards only a file or a spec', () => {
    expect(read('preload.js')).toMatch(/saveToDrive:\s+\(payload\)\s+=> ipcRenderer\.invoke\('google-drive:save', payload\)/);
    expect(read('preload-strip.js')).toMatch(/saveToDrive:\s+\(payload\)\s+=> ipcRenderer\.invoke\('google-drive:save', payload\)/);
    expect(read('main.js')).toMatch(/ipcMain\.handle\('google-drive:save'/);
  });

  it('"save that to my Drive" gets a confirm card in both windows', () => {
    expect(read('src/strip/ipc-handlers.js')).toMatch(/save_to_drive:\s+\{ icon: '📁', title: 'Save to Google Drive\?' \}/);
    expect(read('src/overlay/ipc-handlers.js')).toMatch(/action\.type === 'save_to_drive' \|\| action\.type === 'save_to_onedrive'\) \{\n\s*card = buildDriveSaveCard\(action\);/);
  });

  it('Settings → Connect offers Reconnect when the grant predates Save to Drive', () => {
    const s = read('src/overlay/settings.js');
    expect(s).toMatch(/_intReconnect = new Set\(list\.filter\(i => i && i\.needsReconnect\)/);
    expect(s).toMatch(/data-reconnect="1">Reconnect<\/button>/);
  });
});
