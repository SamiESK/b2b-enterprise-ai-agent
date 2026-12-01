import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Save to Google Drive: files QuickMind generates (PDF, Word, Excel, CSV) go
// into the user's Drive — from a button on the file card, or "save that to my
// Drive" confirmed on a card. Scope drive.file: only files QuickMind creates.
const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const D = require_(path.resolve(SERVER, 'integrations/driveUpload.js'));
const read = (...p) => readFileSync(path.resolve(SERVER, ...p), 'utf8');

const fakeFetch = (status, data) => {
  const calls = [];
  const fn = async (url, opts) => { calls.push({ url, opts }); return { ok: status >= 200 && status < 300, status, json: async () => data }; };
  fn.calls = calls;
  return fn;
};

describe('the upload', () => {
  it('multipart: JSON metadata then the bytes, to the drive.file upload endpoint', async () => {
    const f = fakeFetch(200, { id: 'abc', name: 'Q3 Report.pdf', webViewLink: 'https://drive.google.com/file/d/abc/view' });
    const r = await D.uploadToDrive('tok', { filename: 'Q3 Report.pdf', mime: 'application/pdf', buffer: Buffer.from('%PDF-1.4 x') }, { fetchImpl: f });
    expect(r).toEqual({ ok: true, id: 'abc', name: 'Q3 Report.pdf', link: 'https://drive.google.com/file/d/abc/view' });
    const { url, opts } = f.calls[0];
    expect(url).toMatch(/^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?uploadType=multipart/);
    expect(opts.headers.Authorization).toBe('Bearer tok');
    expect(opts.headers['Content-Type']).toMatch(/^multipart\/related; boundary=/);
    const body = opts.body.toString('utf8');
    expect(body).toContain('{"name":"Q3 Report.pdf","mimeType":"application/pdf"}');
    expect(body).toContain('%PDF-1.4 x');
  });

  it('a missing permission asks for a reconnect; a disabled Drive API does not; never throws', async () => {
    const buf = Buffer.from('x');
    const scopeErr = { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }], details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } };
    const apiOff = { error: { code: 403, message: 'Google Drive API has not been used in project 1 before or it is disabled.', errors: [{ reason: 'accessNotConfigured' }] } };
    expect(await D.uploadToDrive('t', { filename: 'a.pdf', buffer: buf }, { fetchImpl: fakeFetch(403, scopeErr) })).toMatchObject({ ok: false, reconnect: true });
    const off = await D.uploadToDrive('t', { filename: 'a.pdf', buffer: buf }, { fetchImpl: fakeFetch(403, apiOff) });
    expect(off).toMatchObject({ ok: false, apiDisabled: true });
    expect(off.reconnect).toBeUndefined();
    expect(await D.uploadToDrive('t', { filename: 'a.pdf', buffer: buf }, { fetchImpl: fakeFetch(401, {}) })).toMatchObject({ ok: false, reconnect: true });
    expect((await D.uploadToDrive('t', { filename: 'a.pdf', buffer: buf }, { fetchImpl: fakeFetch(403, { error: { message: 'quota' } }) })).reconnect).toBeUndefined();
    expect(await D.uploadToDrive('t', { filename: 'a.pdf', buffer: buf }, { fetchImpl: fakeFetch(500, {}) })).toMatchObject({ ok: false });
    expect(await D.uploadToDrive('t', { filename: 'a.pdf', buffer: buf }, { fetchImpl: async () => { throw new Error('x'); } })).toMatchObject({ ok: false });
    // Past Drive's own 5,120 GB (QuickMind's 15 MB limit is gone, 2026-11-08).
    const overDrive = Object.defineProperty(Buffer.alloc(1), 'length', { value: D.MAX_BYTES + 1 });
    expect(await D.uploadToDrive('t', { filename: 'a.pdf', buffer: overDrive }, { fetchImpl: fakeFetch(200, { id: 'x' }) }))
      .toMatchObject({ ok: false, error: 'That file is larger than Google Drive takes (5,120 GB)' });
  });

  it('names are safe: no paths, only the types QuickMind makes', () => {
    expect(D.safeName('../../etc/Q3 Report.pdf')).toBe('Q3 Report.pdf');
    expect(D.safeName('notes', 'text/csv')).toBe('notes.csv');
    expect(D.safeName('run.exe')).toBe('run.pdf');
    expect(D.mimeFor('a.xlsx')).toBe(D.MIME_BY_EXT.xlsx);
  });

  it('knows who must reconnect: a grant without drive.file', () => {
    const cfg = require_(path.resolve(SERVER, 'integrations/config.js'));
    const scopes = (cfg.PROVIDERS || cfg).google.scopes;
    expect(scopes).toContain(D.DRIVE_FILE_SCOPE);
    const old = scopes.filter((s) => s !== D.DRIVE_FILE_SCOPE).join(' ');
    expect(D.missingScopes(old, scopes)).toEqual([D.DRIVE_FILE_SCOPE]);
    expect(D.missingScopes(scopes.join(' '), scopes)).toEqual([]);
  });
});

describe('wiring', () => {
  const routes = read('routes/integrations.js');
  it('the button endpoint takes bytes or a spec, and the list flags needsReconnect', () => {
    expect(routes).toMatch(/router\.post\('\/google\/drive\/save', authenticate,/);
    expect(routes).toMatch(/b\.spec && typeof b\.spec === 'object'/);
    expect(routes).toMatch(/needsReconnect: \(r\.provider === 'google' && !!r\.scope\s*&& missingScopes\(r\.scope, PROVIDERS\.google\.scopes\)\.length > 0\)/);
  });

  it('the voice path is a confirm-first action with the file attached by the server', () => {
    const actions = read('integrations/actions.js');
    expect(actions).toMatch(/save_to_drive:\s+googleSaveToDrive/);
    expect(actions).toMatch(/type: 'save_to_drive'/);
    const ai = read('routes/ai.js');
    const block = ai.slice(ai.indexOf("if (action && action.type === 'save_to_drive')"), ai.indexOf("res.write(`data: ${JSON.stringify({ type: 'action', action })}"));
    expect(block).toMatch(/action\.spec = spec;/);
    expect(block).toMatch(/action\.provider = 'google';/);
    expect(block).toMatch(/if \(!spec\) \{/);                       // no file → no card
  });
});

describe('a Google refusal reaches the app with its reason', () => {
  it('uses 424 (Google refused), never a 5xx that arrives as a bare "API error 502"', () => {
    const routes = read('routes/integrations.js');
    const save = routes.slice(routes.indexOf("router.post('/google/drive/save'"), routes.indexOf('// ── GET /api/integrations/gmail/thread'));
    expect(save).toMatch(/res\.status\(r\.reconnect \? 409 : 424\)\.json\(\{ error: r\.error, code \}\)/);
    expect(save).not.toMatch(/status\(5\d\d\)|: 502\)/);
  });
});
