'use strict';

const LIMITS = Object.freeze({ blocked: 100, preferred: 20, city: 80 });

const AGGREGATOR_DOMAINS = Object.freeze([
  'news.google.com',
  'news.yahoo.com',
  'msn.com',
  'flipboard.com',
  'newsbreak.com',
  'smartnews.com',
  'apple.news',
  'newsnow.co.uk',
]);

const SOURCE_RULE = `
SOURCES: when the original publisher and an aggregator or re-post cover the same item, use and cite the original publisher. For news, use more than one outlet when several cover the story, and say which outlet each point comes from.`;

const MESSAGES = {
  not_found: 'No such company.',
  nothing_to_change: 'Send blocked, preferred or location.',
  bad_field: 'Only blocked, preferred and location can be set.',
  bad_list: 'blocked and preferred are lists of site names, like example.com.',
  bad_domain: (d) => `Not a plain site name: ${d}. Write it like example.com, with no https://, path or port.`,
  too_many: (k) => `At most ${LIMITS[k]} ${k} sites.`,
  in_both: (d) => `${d} cannot be both blocked and preferred.`,
  bad_location: 'location needs a two-letter country code, like FR, and may have a city.',
  bad_country: (c) => `Not a country code: ${c}. Use the two-letter code, like FR or SA.`,
  bad_city: `The city must be 1 to ${LIMITS.city} letters, spaces, dots, hyphens or apostrophes.`,
};

function httpError(status, code, message) {
  return Object.assign(new Error(message || MESSAGES[code]), { status, code });
}

const DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
const CITY_RE = /^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u;

function cleanDomain(value) {
  if (typeof value !== 'string') return null;
  const d = value.trim().toLowerCase();
  return DOMAIN_RE.test(d) ? d : null;
}

let _regions = null;
function _knownCountry(code) {
  try {
    if (!_regions) _regions = new Intl.DisplayNames(['en'], { type: 'region' });
    const name = _regions.of(code);
    return !!name && name !== code && !/^unknown/i.test(name);
  } catch { return true; }
}

function empty() {
  return { blocked: [], preferred: [], location: null };
}

function normalize(stored) {
  const s = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const list = (v) => (Array.isArray(v) ? v.map(cleanDomain).filter(Boolean) : []);
  const loc = s.location && typeof s.location === 'object' && /^[A-Z]{2}$/.test(String(s.location.country || ''))
    ? { country: s.location.country, city: typeof s.location.city === 'string' && s.location.city ? s.location.city : null }
    : null;
  return { blocked: [...new Set(list(s.blocked))], preferred: [...new Set(list(s.preferred))], location: loc };
}

function isEmpty(settings) {
  const s = normalize(settings);
  return !s.blocked.length && !s.preferred.length && !s.location;
}

function _cleanList(value, key) {
  if (!Array.isArray(value)) throw httpError(400, 'bad_list');
  const out = [];
  for (const v of value) {
    const d = cleanDomain(v);
    if (!d) throw httpError(400, 'bad_domain', MESSAGES.bad_domain(String(v).slice(0, 100)));
    if (!out.includes(d)) out.push(d);
  }
  if (out.length > LIMITS[key]) throw httpError(400, 'too_many', MESSAGES.too_many(key));
  return out;
}

function _cleanLocation(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw httpError(400, 'bad_location');
  const country = String(value.country == null ? '' : value.country).trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country) || !_knownCountry(country)) throw httpError(400, 'bad_country', MESSAGES.bad_country(country.slice(0, 10) || '(empty)'));
  let city = null;
  if (value.city != null && String(value.city).trim() !== '') {
    city = String(value.city).trim().replace(/\s+/g, ' ');
    if (city.length > LIMITS.city || !CITY_RE.test(city)) throw httpError(400, 'bad_city');
  }
  return { country, city };
}

function cleanSettings(body, current) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  if (!b || !Object.keys(b).length) throw httpError(400, 'nothing_to_change');
  for (const k of Object.keys(b)) if (!['blocked', 'preferred', 'location'].includes(k)) throw httpError(400, 'bad_field');
  const out = normalize(current);
  if ('blocked' in b) out.blocked = _cleanList(b.blocked, 'blocked');
  if ('preferred' in b) out.preferred = _cleanList(b.preferred, 'preferred');
  if ('location' in b) out.location = _cleanLocation(b.location);
  const both = out.blocked.find((d) => out.preferred.includes(d));
  if (both) throw httpError(400, 'in_both', MESSAGES.in_both(both));
  return out;
}

function searchTool(base, settings) {
  const s = normalize(settings);
  if (!s.blocked.length && !s.location) return base;
  const out = { ...base };
  if (s.blocked.length) out.blocked_domains = [...s.blocked];
  if (s.location) out.user_location = { type: 'approximate', country: s.location.country, ...(s.location.city ? { city: s.location.city } : {}) };
  return out;
}

function searchNote(settings) {
  const s = normalize(settings);
  if (isEmpty(s)) return '';
  const lines = ['\nWEB SEARCH SETTINGS OF THIS ORGANIZATION:'];
  if (s.preferred.length) lines.push(`- Preferred sites: ${s.preferred.join(', ')}. Search these first and cite them when they cover the question; still use other good sources when they do not.`);
  if (s.blocked.length) lines.push(`- Blocked sites: ${s.blocked.join(', ')}. Do not use or cite them.`);
  if (s.location) lines.push(`- Local results are for ${s.location.city ? `${s.location.city}, ` : ''}${s.location.country}, when the question is about a place or local matters.`);
  return `${lines.join('\n')}\n`;
}

function hostOf(url) {
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase().replace(/\.$/, '');
  } catch { return ''; }
}

function publisherOf(url) {
  return hostOf(url).replace(/^(?:www|m|amp|mobile)\./, '');
}

function onSite(host, domain) {
  const h = host.replace(/^www\./, '');
  const d = domain.replace(/^www\./, '');
  return h === d || h.endsWith(`.${d}`);
}

function isAggregator(url) {
  const host = hostOf(url);
  return !!host && AGGREGATOR_DOMAINS.some((d) => onSite(host, d));
}

function _title(title, url) {
  const t = String(title || '').trim();
  if (!t || t === url) return '';
  const parts = t.split(/\s+[-|–—]\s+/);
  const main = parts.length > 1 ? parts.slice(0, -1).join(' ') : t;
  return main.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function storyKey(source) {
  if (!source || typeof source.url !== 'string') return '';
  const publisher = publisherOf(source.url);
  const title = _title(source.title, source.url);
  if (!publisher || title.length < 15) return '';
  return `${publisher}|${title}`;
}

function orderSources(sources, settings) {
  const s = normalize(settings);
  const seen = new Set();
  const kept = [];
  let blocked = 0;
  let merged = 0;
  for (const src of Array.isArray(sources) ? sources : []) {
    if (!src || typeof src.url !== 'string') continue;
    const host = hostOf(src.url);
    if (host && s.blocked.some((d) => onSite(host, d))) { blocked++; continue; }
    const key = storyKey(src);
    if (key && seen.has(key)) { merged++; continue; }
    if (key) seen.add(key);
    const publisher = publisherOf(src.url);
    const out = { ...src, ...(publisher ? { publisher } : {}) };
    if (host && s.preferred.some((d) => onSite(host, d))) out.preferred = true;
    else if (isAggregator(src.url)) out.aggregator = true;
    kept.push(out);
  }
  const count = new Map();
  const ranked = kept.map((src, i) => {
    const p = src.publisher || src.url;
    const nth = count.get(p) || 0;
    count.set(p, nth + 1);
    return { src, i, nth, group: src.preferred ? 0 : (src.aggregator ? 2 : 1) };
  });
  ranked.sort((a, b) => a.group - b.group || a.nth - b.nth || a.i - b.i);
  return { sources: ranked.map((r) => r.src), blocked, merged };
}

module.exports = {
  LIMITS, AGGREGATOR_DOMAINS, SOURCE_RULE, MESSAGES,
  cleanDomain, empty, normalize, isEmpty, cleanSettings, searchTool, searchNote,
  hostOf, publisherOf, onSite, isAggregator, storyKey, orderSources,
};
