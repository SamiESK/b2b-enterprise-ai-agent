'use strict';


const dns = require('dns');
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const { Agent, buildConnector, fetch: undiciFetch } = require('undici');

const MAX_REDIRECTS = 5;
const DATA_SOURCE_CAS_ENV = 'QM_DATA_SOURCE_CAS';

class BlockedUrlError extends Error {
  constructor(message) { super(message); this.name = 'BlockedUrlError'; this.code = 'blocked_url'; }
}

function _v4ToInt(ip) {
  return ip.split('.').reduce((n, o) => (n * 256) + Number(o), 0);
}

const _V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([base, bits]) => [_v4ToInt(base), bits]);

function _v4Blocked(ip) {
  const n = _v4ToInt(ip);
  return _V4_BLOCKED.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    return n >= base && n < base + size;
  });
}

function _v6Groups(ip) {
  let s = ip.toLowerCase().split('%')[0];
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = _v4ToInt(v4[1]);
    s = s.slice(0, -v4[1].length) + `${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
  }
  const parse = (part) => (part ? part.split(':').map((x) => parseInt(x, 16)) : []);
  if (!s.includes('::')) return parse(s);
  const [head, rest] = s.split('::');
  const h = parse(head);
  const r = parse(rest);
  return [...h, ...new Array(Math.max(0, 8 - h.length - r.length)).fill(0), ...r];
}

function _v6Blocked(ip) {
  const g = _v6Groups(ip);
  if (g.length !== 8 || g.some((x) => !Number.isFinite(x))) return true;
  const embeddedV4 = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (g.every((x) => x === 0)) return true;
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return _v4Blocked(embeddedV4());
  if (g.slice(0, 6).every((x) => x === 0)) return _v4Blocked(embeddedV4());
  if (g[0] === 0x64 && g[1] === 0xff9b) return _v4Blocked(embeddedV4());
  if (g[0] === 0x2002) return _v4Blocked(`${g[1] >> 8}.${g[1] & 255}.${g[2] >> 8}.${g[2] & 255}`);
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  if (g[0] === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return true;
  return false;
}

function isBlockedAddress(ip) {
  const fam = net.isIP(String(ip || ''));
  if (fam === 4) return _v4Blocked(ip);
  if (fam === 6) return _v6Blocked(ip);
  return true;
}

const _allowCache = new Map();
function _privateAllow(envName = 'QM_PRIVATE_HOSTS') {
  const raw = process.env[envName] || '';
  const hit = _allowCache.get(envName);
  if (hit && hit.raw === raw) return hit.v;
  const hosts = new Set(), cidrs = [];
  for (const item of raw.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(item);
    if (m && net.isIP(m[1]) === 4 && Number(m[2]) >= 8 && Number(m[2]) <= 32) cidrs.push([_v4ToInt(m[1]), Number(m[2])]);
    else if (net.isIP(item) === 4) cidrs.push([_v4ToInt(item), 32]);
    else if (/^[a-z0-9.-]+$/.test(item)) hosts.add(item);
  }
  const v = { hosts, cidrs };
  _allowCache.set(envName, { raw, v });
  return v;
}
const _NEVER_V4 = [['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16]].map(([b, n]) => [_v4ToInt(b), n]);
const _inV4 = (ip, list) => { const n = _v4ToInt(ip); return list.some(([base, bits]) => n >= base && n < base + 2 ** (32 - bits)); };

function _readCas(file) {
  if (!file) return '';
  let pem = '';
  try { pem = fs.readFileSync(file, 'utf8'); } catch { return ''; }
  return /-----BEGIN CERTIFICATE-----/.test(pem) ? pem : '';
}

function _makeConnector({ lookup, listedName, listedAddress, cas }) {
  const plain = buildConnector({ lookup });
  if (!cas) return plain;
  const trusted = buildConnector({ lookup, ca: [...tls.rootCertificates, cas] });
  return function connect(opts, callback) {
    if (opts.protocol !== 'https:') return plain(opts, callback);
    const host = String(opts.hostname || '').replace(/^\[|\]$/g, '');
    if (listedName(host)) return trusted(opts, callback);
    if (net.isIP(host)) return plain(opts, callback);
    lookup(host, { all: true }, (err, list) => {
      if (err) return callback(err);
      const addrs = Array.isArray(list) ? list : [];
      if (!addrs.length || !addrs.every((a) => listedAddress(host, a.address))) return plain(opts, callback);
      return trusted({ ...opts, hostname: addrs[0].address, servername: opts.servername || host }, callback);
    });
  };
}

function _makeGuard(envName, maxRedirects = MAX_REDIRECTS, casEnv = '') {
  function allowedPrivate(hostname, ip) {
    const { hosts, cidrs } = _privateAllow(envName);
    if (!hosts.size && !cidrs.length) return false;
    let a = String(ip || '');
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
    if (mapped) a = mapped[1];
    if (net.isIP(a) !== 4) return false;
    if (_inV4(a, _NEVER_V4)) return false;
    return hosts.has(String(hostname || '').toLowerCase()) || _inV4(a, cidrs);
  }

  function _listedHost(host) {
    const { hosts, cidrs } = _privateAllow(envName);
    if (hosts.has(host.toLowerCase())) return true;
    return net.isIP(host) === 4 && _inV4(host, cidrs) && !_inV4(host, _NEVER_V4);
  }

  function checkUrl(input) {
    let u;
    try { u = new URL(String(input)); } catch { throw new BlockedUrlError('not a valid URL'); }
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const listed = _listedHost(host);
    if (u.protocol !== 'https:' && !(listed && u.protocol === 'http:')) throw new BlockedUrlError('only https URLs are allowed');
    if (u.username || u.password) throw new BlockedUrlError('URLs with credentials are not allowed');
    if (net.isIP(host) && isBlockedAddress(host) && !listed) throw new BlockedUrlError('that address is not reachable from QuickMind');
    if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host) && !listed) throw new BlockedUrlError('that address is not reachable from QuickMind');
    return u;
  }

  function guardedLookup(hostname, options, callback) {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: options.family }];
      const bad = list.find((a) => isBlockedAddress(a.address) && !allowedPrivate(hostname, a.address));
      if (bad || !list.length) {
        return callback(new BlockedUrlError(`${hostname} resolves to an address QuickMind may not reach`));
      }
      if (options.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  }

  function makeSafeFetch(fetchImpl) {
    return async function safeFetch(input, init = {}) {
      let url = checkUrl(input instanceof URL ? input.href : (input && input.url) || input);
      let opts = { ...init, redirect: 'manual' };
      for (let hop = 0; ; hop++) {
        const res = await fetchImpl(url.href, opts);
        if (![301, 302, 303, 307, 308].includes(res.status)) return _toWebResponse(res, url.href);
        const loc = res.headers.get('location');
        if (!loc) return _toWebResponse(res, url.href);
        if (hop >= maxRedirects) throw new BlockedUrlError('too many redirects');
        try { await res.body?.cancel(); } catch { }
        url = checkUrl(new URL(loc, url));
        const method = String(opts.method || 'GET').toUpperCase();
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          opts = { ...opts, method: 'GET', body: undefined };
        }
      }
    };
  }

  const cas = casEnv ? _readCas(process.env[casEnv]) : '';
  const dispatcher = new Agent({ connect: _makeConnector({ lookup: guardedLookup, listedName: _listedHost, listedAddress: allowedPrivate, cas }) });
  const guardedFetch = (url, opts) => undiciFetch(url, { ...opts, dispatcher });
  return { allowedPrivate, checkUrl, guardedLookup, makeSafeFetch, safeFetch: makeSafeFetch(guardedFetch) };
}

const _NULL_BODY = new Set([101, 103, 204, 205, 304]);
function _toWebResponse(res, finalUrl) {
  if (!res || res instanceof Response) return _withUrl(res, finalUrl);
  if (!res.headers || typeof res.headers[Symbol.iterator] !== 'function' || typeof res.arrayBuffer !== 'function') return res;
  return _withUrl(new Response(_NULL_BODY.has(res.status) ? null : res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: [...res.headers],
  }), finalUrl);
}
function _withUrl(res, finalUrl) {
  if (res && finalUrl && !res.url) { try { Object.defineProperty(res, 'url', { value: finalUrl }); } catch { } }
  return res;
}

const _main = _makeGuard('QM_PRIVATE_HOSTS', MAX_REDIRECTS, DATA_SOURCE_CAS_ENV);
const WEB_PAGE_HOSTS_ENV = 'QM_WEB_PAGE_HOSTS';
const WEB_PAGE_MAX_REDIRECTS = 3;
const webPages = _makeGuard(WEB_PAGE_HOSTS_ENV, WEB_PAGE_MAX_REDIRECTS);
const { allowedPrivate, checkUrl } = _main;
const _guardedLookup = _main.guardedLookup;
const _makeSafeFetch = _main.makeSafeFetch;
const safeFetch = _main.safeFetch;

module.exports = { safeFetch, checkUrl, isBlockedAddress, allowedPrivate, BlockedUrlError, _guardedLookup, _makeSafeFetch, MAX_REDIRECTS, webPages, WEB_PAGE_HOSTS_ENV, WEB_PAGE_MAX_REDIRECTS, DATA_SOURCE_CAS_ENV, _makeConnector, _readCas };
