'use strict';

/**
 * imageSearch.js — fetch a small set of relevant photos for a query so the AI
 * can *show* images (a place, a dish, a landmark) instead of describing them.
 *
 * Provider-agnostic: the AI emits an [IMAGES]{"query":"..."} marker, the route
 * calls searchImages(), and whatever provider is configured returns a uniform
 * shape the strip renderer already understands:
 *
 *     { url, imageUrl, title }
 *       url      → source page (opened when the user clicks the thumbnail)
 *       imageUrl → the thumbnail to display
 *       title    → alt text / attribution
 *
 * Default provider is Pexels (free, licensed stock — zero cost, no copyright
 * risk, ideal for places/nature/food/travel). Set IMAGE_PROVIDER=brave with a
 * BRAVE_API_KEY to swap in real web-image search (any subject, paid per query)
 * without touching any caller. Missing key / any error → returns [] so the
 * feature degrades silently and the text answer is unaffected.
 */

const logger = require('./logger');
const { IMAGES } = require('./config');

async function _fetchJson(url, headers, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

// ── Pexels (default) ──────────────────────────────────────────────────────────
async function _pexels(query, count) {
  const key = IMAGES.pexelsKey;
  if (!key) { logger.warn('images', 'PEXELS_API_KEY not set — image search disabled'); return []; }
  const url = `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=${count}&orientation=landscape`;
  const json = await _fetchJson(url, { Authorization: key }, IMAGES.timeoutMs);
  return (json.photos || []).slice(0, count).map((p) => ({
    url:      p.url,                                   // pexels page (source/attribution)
    imageUrl: (p.src && (p.src.large || p.src.medium)) || '',
    full:     (p.src && (p.src.large2x || p.src.original || p.src.large)) || '', // hi-res for the in-app lightbox
    title:    p.alt || (p.photographer ? `Photo by ${p.photographer}` : ''),
  })).filter((x) => x.imageUrl);
}

// ── Brave image search (opt-in: IMAGE_PROVIDER=brave) ─────────────────────────
async function _brave(query, count) {
  const key = IMAGES.braveKey;
  if (!key) { logger.warn('images', 'BRAVE_API_KEY not set — image search disabled'); return []; }
  const url = `https://api.search.brave.com/res/v1/images/search?q=${encodeURIComponent(query)}&count=${count}`;
  const json = await _fetchJson(url, { Accept: 'application/json', 'X-Subscription-Token': key }, IMAGES.timeoutMs);
  return (json.results || []).slice(0, count).map((r) => ({
    url:      r.url,
    imageUrl: (r.thumbnail && r.thumbnail.src) || (r.properties && r.properties.url) || '',
    full:     (r.properties && r.properties.url) || (r.thumbnail && r.thumbnail.src) || '',
    title:    r.title || '',
  })).filter((x) => x.imageUrl);
}

const PROVIDERS = { pexels: _pexels, brave: _brave };

/**
 * Search for images. Never throws — returns [] on any failure.
 * @param {string} query
 * @param {{count?: number}} [opts]
 * @returns {Promise<Array<{url:string,imageUrl:string,title:string}>>}
 */
async function searchImages(query, { count = IMAGES.count } = {}) {
  const q = (query || '').trim();
  if (!IMAGES.enabled || !q) return [];
  const provider = PROVIDERS[IMAGES.provider] || _pexels;
  try {
    const results = await provider(q, Math.min(count, IMAGES.maxCount));
    logger.info('images', `"${q}" → ${results.length} via ${IMAGES.provider}`);
    return results;
  } catch (e) {
    logger.warn('images', `search failed for "${q}": ${e.message}`);
    return [];
  }
}

module.exports = { searchImages };
