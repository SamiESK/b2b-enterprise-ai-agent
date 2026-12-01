import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const C = require('../scripts/configure-connector-callback');
const callback = 'https://executor.example:4788/api/oauth/callback';
const account = '123456789012';
const name = '/quickmind/staging/api/CONNECTOR_EXTRA_REDIRECTS';
const options = { environment: 'staging', accountId: account, region: 'us-east-1', apply: false };

function fixture(before = null, extra = {}) {
  let current = before;
  const requests = [];
  const backup = vi.fn();
  const request = vi.fn((args, settings = {}) => {
    requests.push({ args, settings });
    if (args[0] === 'sts') return { Account: account };
    if (args[1] === 'get-parameter') return current ? { Parameter: { ...current } } : null;
    if (args[1] === 'describe-parameters') return { Parameters: [{ ...before, Tier: 'Standard', ...extra }] };
    if (args[1] === 'put-parameter') {
      const payload = JSON.parse(settings.input);
      current = { Name: name, Type: payload.Type, Value: payload.Value, Version: (current?.Version || 0) + 1 };
      return { Version: current.Version };
    }
    throw new Error('Unexpected fixture request');
  });
  return { request, saveBackup: backup, requests, setCurrent(value) { current = value; } };
}

describe('hosted callback operator configuration', () => {
  it('defaults to preview and requires an explicit account/environment and apply backup', () => {
    expect(C.parseArgs(['--environment', 'staging', '--account-id', account])).toEqual(options);
    for (const args of [[], ['--environment', 'production'], ['--environment', '../other', '--account-id', account],
      ['--environment', 'staging', '--account-id', account, '--apply'],
      ['--environment', 'staging', '--account-id', account, '--apply', '--apply']]) {
      expect(() => C.parseArgs(args)).toThrow();
    }
  });

  it('accepts exact HTTPS callbacks without normalizing ports or paths', () => {
    expect(C.validateCallback(callback)).toBe(callback);
    expect(C.validateCallback('https://executor.example:443/callback?client=one')).toBe('https://executor.example:443/callback?client=one');
    for (const bad of ['http://localhost:4788/callback', 'https://*.example/cb', 'https://user:password@example.com/cb',
      'https://example.com/cb#fragment', 'https://example.com/cb#', 'https://example.com/cb,https://other.example/cb',
      "https://example.com/cb'", 'https://example.com/with space', 'https://example.com\\other', 'not-a-url']) {
      expect(() => C.validateCallback(bad)).toThrow();
    }
  });

  it('preserves existing entries verbatim and does not append an existing exact entry', () => {
    const old = 'https://one.example/cb, https://two.example/cb';
    expect(C.appendCallback(old, callback)).toEqual({ changed: true, value: `${old},${callback}`, count: 2 });
    expect(C.appendCallback(` ${callback} `, callback)).toEqual({ changed: false, value: ` ${callback} `, count: 1 });
    expect(() => C.appendCallback('x'.repeat(4096), callback)).toThrow();
  });

  it('preview reads only the identity and named setting, without writing or making a backup', () => {
    const io = fixture();
    const result = C.configure(options, callback, io);
    expect(result).toMatchObject({ action: 'append-one-callback', applied: false, existingEntries: 0 });
    expect(io.requests.map(({ args }) => args.slice(0, 2))).toEqual([['sts', 'get-caller-identity'], ['ssm', 'get-parameter']]);
    expect(io.saveBackup).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(callback);
  });

  it('refuses the wrong AWS account before reading or writing parameters', () => {
    const io = fixture();
    expect(() => C.configure({ ...options, accountId: '999999999999', apply: true }, callback, io)).toThrow(/account/);
    expect(io.request).toHaveBeenCalledTimes(1);
    expect(io.saveBackup).not.toHaveBeenCalled();
  });

  it('creates only an absent named setting after its backup, with value in stdin rather than argv', () => {
    const io = fixture();
    const result = C.configure({ ...options, apply: true, backupFile: '/private/backup.json' }, callback, io);
    expect(io.saveBackup).toHaveBeenCalledWith('/private/backup.json', expect.objectContaining({ existed: false, before: null }));
    const write = io.requests.find(({ args }) => args[1] === 'put-parameter');
    expect(write.args).toEqual(['ssm', 'put-parameter', '--cli-input-json', 'file:///dev/stdin']);
    expect(JSON.parse(write.settings.input)).toEqual({ Name: name, Type: 'String', Value: callback, Overwrite: false });
    expect(io.saveBackup.mock.invocationCallOrder[0]).toBeLessThan(io.request.mock.invocationCallOrder[3]);
    expect(result).toMatchObject({ applied: true, version: 1 });
  });

  it('preserves existing SecureString type, tier, KMS key and callback entries', () => {
    const before = { Name: name, Type: 'SecureString', Value: 'https://one.example/cb', Version: 3 };
    const io = fixture(before, { Tier: 'Advanced', KeyId: 'alias/operator-managed-key' });
    C.configure({ ...options, apply: true, backupFile: '/private/backup.json' }, callback, io);
    const write = io.requests.find(({ args }) => args[1] === 'put-parameter');
    expect(JSON.parse(write.settings.input)).toEqual({ Name: name, Type: 'SecureString', Value: `${before.Value},${callback}`,
      Overwrite: true, Tier: 'Advanced', KeyId: 'alias/operator-managed-key' });
    expect(io.saveBackup).toHaveBeenCalledWith('/private/backup.json', expect.objectContaining({ existed: true, before }));
  });

  it('does not write when the exact callback is already present', () => {
    const io = fixture({ Name: name, Type: 'String', Value: callback, Version: 3 });
    expect(C.configure({ ...options, apply: true }, callback, io)).toMatchObject({ action: 'already-present', applied: false });
    expect(io.saveBackup).not.toHaveBeenCalled();
    expect(io.requests.some(({ args }) => args[1] === 'put-parameter')).toBe(false);
  });

  it('stops before writing if backup fails or the parameter changes after capture', () => {
    const io = fixture();
    io.saveBackup.mockImplementationOnce(() => { throw new Error('backup failed'); });
    expect(() => C.configure({ ...options, apply: true }, callback, io)).toThrow('backup failed');
    expect(io.requests.some(({ args }) => args[1] === 'put-parameter')).toBe(false);
    io.saveBackup.mockImplementationOnce(() => io.setCurrent({ Name: name, Type: 'String', Value: 'https://another.example/cb', Version: 1 }));
    expect(() => C.configure({ ...options, apply: true }, callback, io)).toThrow(/changed after preview/);
    expect(io.requests.some(({ args }) => args[1] === 'put-parameter')).toBe(false);
  });

  it('does not treat other AWS failures as an absent parameter', () => {
    const io = fixture();
    io.request.mockImplementationOnce(() => ({ Account: account })).mockImplementationOnce(() => { throw new Error('AccessDenied'); });
    expect(() => C.configure({ ...options, apply: true }, callback, io)).toThrow('AccessDenied');
    expect(io.saveBackup).not.toHaveBeenCalled();
  });

  it('keeps backup files private and refuses to overwrite an earlier rollback record', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-callback-config-test-'));
    try {
      fs.chmodSync(folder, 0o700);
      const file = path.join(folder, 'before.json');
      C.saveBackup(file, { before: { Value: callback } });
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ before: { Value: callback } });
      expect(() => C.saveBackup(file, { changed: true })).toThrow();
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).before.Value).toBe(callback);
      fs.chmodSync(folder, 0o755);
      expect(() => C.saveBackup(path.join(folder, 'public.json'), {})).toThrow(/private directory/);
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  });

  it('reads bounded regular callback files without following a symbolic link', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-callback-input-test-'));
    try {
      const file = path.join(folder, 'callback.txt');
      fs.writeFileSync(file, `${callback}\n`, { mode: 0o600 });
      expect(C.validateCallback(C.readCallbackFile(file))).toBe(callback);
      fs.symlinkSync(file, path.join(folder, 'link'));
      expect(() => C.readCallbackFile(path.join(folder, 'link'))).toThrow();
      fs.writeFileSync(file, 'x'.repeat(4097));
      expect(() => C.readCallbackFile(file)).toThrow(/bounded regular file/);
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  });

  it('reports an uncertain write without leaking callback data or attempting rollback', () => {
    const io = fixture();
    const original = io.request.getMockImplementation();
    io.request.mockImplementation((args, settings) => {
      if (args[1] === 'put-parameter') throw new Error(`network error with ${callback}`);
      return original(args, settings);
    });
    let error;
    try { C.configure({ ...options, apply: true, backupFile: '/private/backup.json' }, callback, io); }
    catch (caught) { error = caught; }
    expect(error.message).toMatch(/write result is uncertain/);
    expect(error.message).not.toContain(callback);
    expect(io.saveBackup).toHaveBeenCalledTimes(1);
    expect(io.request.mock.calls.filter(([args]) => args[1] === 'put-parameter')).toHaveLength(1);
  });
});
