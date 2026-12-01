import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * Admin › Activity's Export CSV in the main process (ipc/enterprise.js,
 * ADR 0037 addendum 2026-11-06, phase 3). The real handlers, with Electron
 * and the API stood in for: the server's file is asked for first (a refusal
 * is said on the page, with no dialog), then saved where the admin chooses,
 * byte for byte (its byte-order mark included, so a spreadsheet reads it as
 * UTF-8), under the name the server gave it, cleaned. Only the filters the
 * page offers go to the server, and only from a company's app.
 */

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const req = createRequire(import.meta.url);

const CSV = '﻿Time (UTC),Person,Email\r\n2026-11-24T10:42:18.000Z,Zoë Ğül,zoe@northwind.example\r\n';
const PRIYA = '11111111-2222-4333-8444-555555555555';

let dir, handlers, api, dialog, enterprise, cleanup;

function load({ isEnterprise = true } = {}) {
  handlers = {};
  dialog = { showSaveDialog: vi.fn(async (_win, opts) => ({ canceled: false, filePath: path.join(dir, path.basename(opts.defaultPath)) })) };
  const set = (id, exports) => { const f = req.resolve(id, { paths: [D] }); req.cache[f] = { id: f, filename: f, loaded: true, exports }; return f; };
  const keys = [
    set('electron', { dialog, BrowserWindow: { fromWebContents: () => ({ id: 1 }) }, app: { getPath: () => dir } }),
    set(path.join(D, 'lib/brand.js'), { isEnterprise: () => isEnterprise, get: () => ({ enterprise: isEnterprise }) }),
    set(path.join(D, 'lib/companyPolicy.js'), { KEYS: [], CHOICES: [], apply() {} }),
  ];
  const file = path.join(D, 'ipc/enterprise.js');
  delete req.cache[file];
  enterprise = req(file);
  api = {
    enterpriseActivityExport: vi.fn(async () => ({ text: CSV, contentType: 'text/csv; charset=utf-8', disposition: 'attachment; filename="activity-requests-7d-2026-11-24.csv"' })),
    enterpriseActivityRequests: vi.fn(async () => ({ requests: [], next: null })),
  };
  enterprise.register({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, api });
  cleanup = () => { for (const k of [...keys, file]) delete req.cache[k]; };
}

const sender = { id: 7 };
const call = (ch, ...args) => handlers[ch]({ sender }, ...args);

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'qm-export-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { if (cleanup) cleanup(); cleanup = null; rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe('Export CSV', () => {
  it('saves the server\'s file where the admin chooses, byte for byte, under its own name', async () => {
    load();
    const r = await call('enterprise:activity-export', { kind: 'requests', range: '7d', tz: 'Europe/Berlin', status: 'error' });
    expect(r).toEqual({ ok: true, name: 'activity-requests-7d-2026-11-24.csv' });
    const opts = dialog.showSaveDialog.mock.calls[0][1];
    expect(path.basename(opts.defaultPath)).toBe('activity-requests-7d-2026-11-24.csv');
    expect(opts.filters).toEqual([{ name: 'CSV (spreadsheet)', extensions: ['csv'] }]);
    const saved = readFileSync(path.join(dir, 'activity-requests-7d-2026-11-24.csv'));
    expect(saved.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));   // the byte-order mark
    expect(saved.toString('utf8')).toBe(CSV);
  });

  it('only the filters the page offers reach the server', async () => {
    load();
    await call('enterprise:activity-export', { kind: 'people', range: 'forever', tz: 'Europe/Berlin', status: 'everything', feature: 'evil', model: 'anthropic/claude-opus-5.5', userId: 'not-a-uuid', q: '  priya  ', extra: 'x' });
    expect(api.enterpriseActivityExport).toHaveBeenCalledWith({ kind: 'people', range: 'month', tz: 'Europe/Berlin', status: undefined, feature: undefined, model: 'anthropic/claude-opus-5.5', userId: undefined, q: 'priya' });
    await call('enterprise:activity-requests', { range: 'today', status: 'problems', feature: 'quickdot', userId: PRIYA, before: "2026-11-24T10:00:00.000000Z|' OR 1=1" });
    expect(api.enterpriseActivityRequests).toHaveBeenLastCalledWith(expect.objectContaining({ range: 'today', status: 'problems', feature: 'quickdot', userId: PRIYA, before: undefined }));
  });

  it('a refusal is said on the page, with no dialog; a dialog closed saves nothing', async () => {
    load();
    api.enterpriseActivityExport.mockRejectedValueOnce(Object.assign(new Error('API error 429'), { body: { error: 'Too many exports. Try again in an hour.', code: 'rate_limited' } }));
    expect(await call('enterprise:activity-export', { kind: 'requests' })).toEqual({ ok: false, error: 'Too many exports. Try again in an hour.', code: 'rate_limited' });
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
    dialog.showSaveDialog.mockResolvedValueOnce({ canceled: true });
    expect(await call('enterprise:activity-export', { kind: 'requests' })).toEqual({ ok: false, canceled: true });
    expect(existsSync(path.join(dir, 'activity-requests-7d-2026-11-24.csv'))).toBe(false);
  });

  it('a name typed without .csv gets it', async () => {
    load();
    dialog.showSaveDialog.mockImplementationOnce(async () => ({ canceled: false, filePath: path.join(dir, 'november') }));
    expect(await call('enterprise:activity-export', { kind: 'requests' })).toEqual({ ok: true, name: 'november.csv' });
    expect(readFileSync(path.join(dir, 'november.csv'), 'utf8')).toBe(CSV);
  });

  it('QuickMind\'s own app has no activity to export', async () => {
    load({ isEnterprise: false });
    expect(await call('enterprise:activity-export', { kind: 'requests' })).toEqual({ ok: false, error: "You're not part of an organization." });
    expect(api.enterpriseActivityExport).not.toHaveBeenCalled();
  });

  it('the server\'s file name is cleaned: no folders, no odd characters, always .csv', () => {
    load();
    expect(enterprise.csvName('attachment; filename="../../etc/evil.csv"', 'x.csv')).not.toMatch(/[\\/]/);
    expect(enterprise.csvName('attachment; filename="report.exe"', 'activity-requests.csv')).toBe('activity-requests.csv');
    expect(enterprise.csvName('', 'activity-people.csv')).toBe('activity-people.csv');
    expect(enterprise.csvName('attachment; filename="activity-people-90d-2026-11-24.csv"', 'x.csv')).toBe('activity-people-90d-2026-11-24.csv');
  });
});
