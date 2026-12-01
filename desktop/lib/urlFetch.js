'use strict';

/**
 * urlFetch.js — Fetch a public web page and return its content as plain text.
 *
 * Used to give the AI full context when the user pastes a URL in their command.
 * Includes the same SSRF protection as pdfExtract.js (blocks RFC-1918 / loopback).
 */

const https = require('https');
const http  = require('http');

const { SCREEN_TEXT_MAX, cutWithNote } = require('./contextBudget');

// A page read from its address goes whole up to the screen-text budget, like
// one read from its tab (lib/contextBudget.js); past it, cut with a note.
const URL_CHAR_LIMIT = SCREEN_TEXT_MAX;
const MAX_BYTES      = 5 * 1024 * 1024; // 5 MB raw HTML cap

// Block requests to private/loopback/link-local addresses (SSRF protection)
function _isSsrfUrl(urlStr) {
  try {
    const { hostname } = new URL(urlStr);
    if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.0\.0\.0|::1|localhost)/i.test(hostname)) return true;
    if (!/^https?:\/\//i.test(urlStr)) return true;
    return false;
  } catch { return true; }
}

function _downloadHtml(url, _depth = 0) {
  return new Promise((resolve, reject) => {
    if (_isSsrfUrl(url)) return reject(new Error('Blocked: private/internal URL'));
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, {
      timeout: 4_000,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; QuickMind/1.0; +https://tryquickmind.com)' },
    }, (res) => {
      const loc = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && loc && _depth < 3) {
        res.resume();
        if (_isSsrfUrl(loc)) return reject(new Error('Blocked: redirect to private URL'));
        return _downloadHtml(loc, _depth + 1).then(resolve, reject);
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
    // Drop entire script / style / nav / header / footer blocks
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(/<nav[\s\S]*?<\/nav>/gi, '')
    .replace(/<header[\s\S]*?<\/header>/gi, '')
    .replace(/<footer[\s\S]*?<\/footer>/gi, '')
    // Block-level tags → newline
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|li|tr|h[1-6]|blockquote|pre|article|section|aside)[^>]*>/gi, '\n')
    // Strip all remaining tags
    .replace(/<[^>]+>/g, '')
    // Decode common entities
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    // Collapse whitespace
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Fetch a URL and return its content as plain text, or null if it fails / is too short.
 * @param {string} url
 * @returns {Promise<string|null>}
 */
async function fetchUrlAsText(url) {
  const html = await _downloadHtml(url);
  const text = _htmlToText(html);
  return text.length >= 100 ? cutWithNote(text, URL_CHAR_LIMIT) : null;
}

module.exports = { fetchUrlAsText };
