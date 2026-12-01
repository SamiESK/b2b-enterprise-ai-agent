'use strict';

// ── Outbound requests to addresses a USER chose ─────────────────────────────
// A user can add their own MCP server (ADR 0011), and the server then makes
// requests to it: discovery, client registration, token exchange, tool calls.
// Some of those URLs are not even the user's: the MCP server's metadata names
// its token and registration endpoints. So a URL from that flow could point
// at this machine (the API on :5000, GoTrue on :9998), at another host on the
// private network, or at the EC2 metadata service (169.254.169.254), which
// hands out the instance role's AWS credentials. That is SSRF.
//
// safeFetch is fetch with three rules:
//   · https only;
//   · the address actually connected to must be public. The check runs in the
//     socket's DNS lookup, so a name that resolves to a private address (or
//     re-resolves to one after a check, DNS rebinding) is refused at connect
//     time; a literal IP in the URL, which skips the lookup, is checked first;
//   · redirects are followed by hand (at most MAX_REDIRECTS), each new URL
//     checked by the same rules.
// Use it for every request whose URL a user, or a server a user chose, can
// influence. Requests to our own fixed providers (Google, OpenRouter, ...)
// do not need it.

const dns = require('dns');
const net = require('net');
const { Agent, fetch: undiciFetch } = require('undici');

const MAX_REDIRECTS = 5;

class BlockedUrlError extends Error {
  constructor(message) { super(message); this.name = 'BlockedUrlError'; this.code = 'blocked_url'; }
}

function _v4ToInt(ip) {
  return ip.split('.').reduce((n, o) => (n * 256) + Number(o), 0);
}

// [network, prefix length] — loopback, private, CGNAT, link-local (metadata),
// "this network", benchmarking, documentation, multicast and reserved.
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

/** Expand an IPv6 address to 8 numbers (handles :: and a trailing dotted v4). */
function _v6Groups(ip) {
  let s = ip.toLowerCase().split('%')[0];
  // A trailing dotted IPv4 (::ffff:1.2.3.4) becomes the two hex groups it is.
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
  if (g.length !== 8 || g.some((x) => !Number.isFinite(x))) return true;   // unparseable: refuse
  const embeddedV4 = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (g.every((x) => x === 0)) return true;                                        // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;              // ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return _v4Blocked(embeddedV4());  // ::ffff:a.b.c.d
  if (g.slice(0, 6).every((x) => x === 0)) return _v4Blocked(embeddedV4());        // ::a.b.c.d (deprecated)
  if (g[0] === 0x64 && g[1] === 0xff9b) return _v4Blocked(embeddedV4());           // 64:ff9b::/96 NAT64
  if (g[0] === 0x2002) return _v4Blocked(`${g[1] >> 8}.${g[1] & 255}.${g[2] >> 8}.${g[2] & 255}`); // 6to4
  if ((g[0] & 0xfe00) === 0xfc00) return true;                                     // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true;                                     // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true;                                     // fec0::/10 site-local
  if ((g[0] & 0xff00) === 0xff00) return true;                                     // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;                             // documentation
  if (g[0] === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return true;         // 100::/64 discard
  return false;
}

/** True when connecting to this IP would reach something that is not the public internet. */
function isBlockedAddress(ip) {
  const fam = net.isIP(String(ip || ''));
  if (fam === 4) return _v4Blocked(ip);
  if (fam === 6) return _v6Blocked(ip);
  return true;
}

// ── A self-hosted server's own network (ADR 0047) ────────────────────────────
// On a customer's own server the data sources ARE on the private network: the
// reason to put the server there. QM_PRIVATE_HOSTS (comma-separated, set by
// whoever installs that server, unset on QuickMind's) names what may be
// reached anyway: exact host names (compass.corp.local) and IPv4 ranges
// (10.20.0.0/16). Listed hosts may also use plain http, as internal services
// often do. This machine itself, link-local (cloud metadata) and "this
// network" are never allowed, listed or not.
function _privateAllow() {
  const raw = process.env.QM_PRIVATE_HOSTS || '';
  if (raw === _allowCache.raw) return _allowCache.v;
  const hosts = new Set(), cidrs = [];
  for (const item of raw.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(item);
    if (m && net.isIP(m[1]) === 4 && Number(m[2]) >= 8 && Number(m[2]) <= 32) cidrs.push([_v4ToInt(m[1]), Number(m[2])]);
    else if (net.isIP(item) === 4) cidrs.push([_v4ToInt(item), 32]);
    else if (/^[a-z0-9.-]+$/.test(item)) hosts.add(item);
  }
  _allowCache.raw = raw; _allowCache.v = { hosts, cidrs };
  return _allowCache.v;
}
const _allowCache = { raw: null, v: null };
const _NEVER_V4 = [['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16]].map(([b, n]) => [_v4ToInt(b), n]);
const _inV4 = (ip, list) => { const n = _v4ToInt(ip); return list.some(([base, bits]) => n >= base && n < base + 2 ** (32 - bits)); };

/** May this private address be reached for this host name, on this server? */
function allowedPrivate(hostname, ip) {
  const { hosts, cidrs } = _privateAllow();
  if (!hosts.size && !cidrs.length) return false;
  let a = String(ip || '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  if (mapped) a = mapped[1];
  if (net.isIP(a) !== 4) return false;               // listed ranges are IPv4; v6 private stays refused
  if (_inV4(a, _NEVER_V4)) return false;
  return hosts.has(String(hostname || '').toLowerCase()) || _inV4(a, cidrs);
}

/** Whether a URL's host is one QM_PRIVATE_HOSTS names (by name, or a listed IP). */
function _listedHost(host) {
  const { hosts, cidrs } = _privateAllow();
  if (hosts.has(host.toLowerCase())) return true;
  return net.isIP(host) === 4 && _inV4(host, cidrs) && !_inV4(host, _NEVER_V4);
}

/** Throws BlockedUrlError unless the URL may be fetched (https, not a blocked literal IP). */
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

/** dns.lookup that refuses names resolving to blocked addresses. */
function _guardedLookup(hostname, options, callback) {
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

// What safeFetch hands back is the global Response. undici's own fetch (the
// one that takes the guarded dispatcher) returns undici's Response, which is
// not `instanceof` the global class, and the MCP SDK reads an error reply only
// when it is: it took the object itself for the body, so an organization's
// Compass refusing a registration read "[object Response]", status and page
// lost (2026-11-05). Same status, headers and body stream; no body where the
// status allows none.
const _NULL_BODY = new Set([101, 103, 204, 205, 304]);
function _toWebResponse(res) {
  if (!res || res instanceof Response) return res;
  // Only a real Response from another fetch is rebuilt; anything else (a
  // test's stand-in) is handed back as it came.
  if (!res.headers || typeof res.headers[Symbol.iterator] !== 'function' || typeof res.arrayBuffer !== 'function') return res;
  return new Response(_NULL_BODY.has(res.status) ? null : res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: [...res.headers],
  });
}

const _dispatcher = new Agent({ connect: { lookup: _guardedLookup } });
const _guardedFetch = (url, opts) => undiciFetch(url, { ...opts, dispatcher: _dispatcher });

/** Build safeFetch over a fetch implementation (the guarded one; a fake in tests). */
function _makeSafeFetch(fetchImpl) {
  return async function safeFetch(input, init = {}) {
    let url = checkUrl(input instanceof URL ? input.href : (input && input.url) || input);
    let opts = { ...init, redirect: 'manual' };
    for (let hop = 0; ; hop++) {
      const res = await fetchImpl(url.href, opts);
      if (![301, 302, 303, 307, 308].includes(res.status)) return _toWebResponse(res);
      const loc = res.headers.get('location');
      if (!loc) return _toWebResponse(res);
      if (hop >= MAX_REDIRECTS) throw new BlockedUrlError('too many redirects');
      try { await res.body?.cancel(); } catch { /* drained or already closed */ }
      url = checkUrl(new URL(loc, url));
      // 303, and 301/302 after a POST, become a GET without a body (fetch's rules).
      const method = String(opts.method || 'GET').toUpperCase();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        opts = { ...opts, method: 'GET', body: undefined };
      }
    }
  };
}

/**
 * fetch() for user-influenced URLs. Same signature and Response as fetch;
 * rejects with BlockedUrlError (directly, or as the `cause` of fetch's
 * TypeError when the DNS answer is refused) when a URL or the address behind
 * it is not allowed. Redirects are followed by hand so each hop is checked.
 */
const safeFetch = _makeSafeFetch(_guardedFetch);

module.exports = { safeFetch, checkUrl, isBlockedAddress, allowedPrivate, BlockedUrlError, _guardedLookup, _makeSafeFetch, MAX_REDIRECTS };
