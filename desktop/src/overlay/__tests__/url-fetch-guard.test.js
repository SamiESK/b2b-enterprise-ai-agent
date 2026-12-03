import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require_ = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const U = require_(path.join(D, 'lib/urlFetch.js'));
const dns = require_('dns');
const https = require_('https');
const http = require_('http');

describe('the link reader refuses internal addresses in every form', () => {
  it.each([
    'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/', 'http://127.1/', 'http://0x7f.1/',
    'http://017700000001/', 'http://[::1]/', 'http://[::]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:a9fe:a9fe]/',
    'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[64:ff9b::a00:1]/', 'http://[2002:a00:1::1]/',
    'http://169.254.169.254/latest/meta-data', 'http://100.64.0.1/', 'http://10.1.2.3/', 'http://172.16.0.1/',
    'http://192.168.1.10/', 'http://0.0.0.0/', 'http://localhost:8080/', 'http://intranet/', 'http://wiki.corp.local/',
    'http://metadata.google.internal/', 'http://router.lan/', 'http://nas.home.arpa/',
    'https://user:pw@example.com/', 'ftp://example.com/', 'file:///etc/passwd', 'nonsense',
  ])('refuses %s', (u) => {
    expect(() => U.checkUrl(u)).toThrow(U.BlockedUrlError);
    expect(U._isSsrfUrl(u)).toBe(true);
  });

  it.each(['https://example.com/a', 'http://example.com/', 'https://93.184.216.34/', 'https://[2606:4700:4700::1111]/'])('allows %s', (u) => {
    expect(() => U.checkUrl(u)).not.toThrow();
  });

  it.each(['8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('a public address is fine: %s', (ip) => {
    expect(U.isBlockedAddress(ip)).toBe(false);
  });
});

describe('a name is checked against every address it resolves to', () => {
  const orig = dns.lookup;
  afterEach(() => { dns.lookup = orig; });
  const answers = { 'intranet.example.com': ['10.20.0.5'], 'mixed.example.com': ['93.184.216.34', 'fd00::5'], 'ok.example.com': ['93.184.216.34'] };
  beforeEach(() => { dns.lookup = (h, _o, cb) => cb(null, (answers[h] || []).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))); });
  const look = (host, opts) => new Promise((resolve) => U.guardedLookup(host, opts, (err, a, f) => resolve(err || (opts.all ? a : [a, f]))));

  it('refuses a public-looking name that points inside the network', async () => {
    expect(await look('intranet.example.com', {})).toBeInstanceOf(U.BlockedUrlError);
    expect(await look('mixed.example.com', { all: true })).toBeInstanceOf(U.BlockedUrlError);
    expect(await look('nothing.example.com', {})).toBeInstanceOf(U.BlockedUrlError);
  });

  it('passes a public answer on, in either shape', async () => {
    expect(await look('ok.example.com', {})).toEqual(['93.184.216.34', 4]);
    expect(await look('ok.example.com', { all: true })).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });
});

describe('redirects are resolved against the page and checked again', () => {
  const realHttps = https.get;
  const realHttp = http.get;
  let script, seen;
  const fakeGet = (url, opts, cb) => {
    seen.push({ url, lookup: opts.lookup });
    const req = new EventEmitter();
    req.destroy = () => {};
    const next = script.shift() || { status: 500 };
    process.nextTick(() => {
      const res = new EventEmitter();
      res.statusCode = next.status;
      res.headers = { ...(next.location ? { location: next.location } : {}), 'content-type': next.type || 'text/html' };
      res.resume = () => {};
      cb(res);
      if (next.body) { res.emit('data', Buffer.from(next.body)); res.emit('end'); }
    });
    return req;
  };
  beforeEach(() => { seen = []; https.get = fakeGet; http.get = fakeGet; });
  afterEach(() => { https.get = realHttps; http.get = realHttp; });

  it('every request carries the checking lookup', async () => {
    script = [{ status: 200, body: 'hello' }];
    expect(await U._downloadHtml('https://example.com/a')).toBe('hello');
    expect(seen).toEqual([{ url: 'https://example.com/a', lookup: U.guardedLookup }]);
  });

  it('a relative Location goes to the same site', async () => {
    script = [{ status: 302, location: '/b' }, { status: 200, body: 'moved here' }];
    expect(await U._downloadHtml('https://example.com/a/x')).toBe('moved here');
    expect(seen.map((s) => s.url)).toEqual(['https://example.com/a/x', 'https://example.com/b']);
  });

  it.each(['http://127.0.0.1/admin', 'http://[::1]/', 'http://2130706433/', 'http://intranet/', '//10.0.0.1/x'])('refuses a redirect to %s', async (loc) => {
    script = [{ status: 301, location: loc }, { status: 200, body: 'inside' }];
    await expect(U._downloadHtml('https://example.com/')).rejects.toThrow(/Blocked: redirect to private URL/);
    expect(seen).toHaveLength(1);
  });

  it('stops after three redirects', async () => {
    script = Array.from({ length: 6 }, () => ({ status: 307, location: '/again' }));
    await expect(U._downloadHtml('https://example.com/')).rejects.toThrow(/too many redirects/);
    expect(seen).toHaveLength(U.MAX_REDIRECTS + 1);
  });

  it('never sends a request for a blocked link', async () => {
    script = [{ status: 200, body: 'x' }];
    await expect(U.fetchUrlAsText('http://169.254.169.254/latest/meta-data')).rejects.toThrow(U.BlockedUrlError);
    expect(seen).toHaveLength(0);
  });
});
