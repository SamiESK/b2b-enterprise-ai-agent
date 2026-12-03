'use strict';


const https = require('https');
const http  = require('http');
const dns   = require('dns');
const net   = require('net');

const { SCREEN_TEXT_MAX, cutWithNote } = require('./contextBudget');

const URL_CHAR_LIMIT = SCREEN_TEXT_MAX;
const MAX_BYTES      = 5 * 1024 * 1024;
const MAX_REDIRECTS  = 3;
const TIMEOUT_MS     = 4_000;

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
  return _V4_BLOCKED.some(([base, bits]) => n >= base && n < base + 2 ** (32 - bits));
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

function checkUrl(input) {
  let u;
  try { u = new URL(String(input)); } catch { throw new BlockedUrlError('Blocked: not a valid URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new BlockedUrlError('Blocked: only http and https links');
  if (u.username || u.password) throw new BlockedUrlError('Blocked: URL with credentials');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new BlockedUrlError('Blocked: no host');
  if (net.isIP(host) && isBlockedAddress(host)) throw new BlockedUrlError('Blocked: private/internal URL');
  if (!net.isIP(host) && (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa)\.?$/i.test(host) || !host.includes('.'))) {
    throw new BlockedUrlError('Blocked: private/internal URL');
  }
  return u;
}

function _isSsrfUrl(urlStr) {
  try { checkUrl(urlStr); return false; } catch { return true; }
}

function guardedLookup(hostname, options, callback) {
  const opts = typeof options === 'object' && options ? options : { family: options };
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: opts.family }];
    if (!list.length || list.some((a) => isBlockedAddress(a.address))) {
      return callback(new BlockedUrlError(`Blocked: ${hostname} resolves to a private/internal address`));
    }
    if (opts.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

function _downloadHtml(url, _depth = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = checkUrl(url); } catch (e) { return reject(e); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u.href, {
      timeout: TIMEOUT_MS,
      lookup: guardedLookup,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; QuickMind/1.0; +https://tryquickmind.com)' },
    }, (res) => {
      const loc = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && loc) {
        res.resume();
        if (_depth >= MAX_REDIRECTS) return reject(new BlockedUrlError('Blocked: too many redirects'));
        let next;
        try { next = checkUrl(new URL(loc, u)).href; } catch (e) { return reject(new BlockedUrlError(`Blocked: redirect to private URL (${e.message})`)); }
        return _downloadHtml(next, _depth + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const ct = res.headers['content-type'] || '';
      if (!ct.includes('text/html') && !ct.includes('text/plain')) {
        res.resume();
        return reject(new Error(`Non-text content type: ${ct.split(';')[0].trim()}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_BYTES) { req.destroy(); reject(new Error('Page too large (> 5 MB)')); }
        else chunks.push(chunk);
      });
      res.on('end',   () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('error',   reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Fetch timeout')); });
  });
}

function _htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(/<nav[\s\S]*?<\/nav>/gi, '')
    .replace(/<header[\s\S]*?<\/header>/gi, '')
    .replace(/<footer[\s\S]*?<\/footer>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|li|tr|h[1-6]|blockquote|pre|article|section|aside)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function fetchUrlAsText(url) {
  const html = await _downloadHtml(url);
  const text = _htmlToText(html);
  return text.length >= 100 ? cutWithNote(text, URL_CHAR_LIMIT) : null;
}

module.exports = { fetchUrlAsText, checkUrl, isBlockedAddress, guardedLookup, BlockedUrlError, MAX_REDIRECTS, _isSsrfUrl, _downloadHtml };
