'use strict';

const { storyKey } = require('./webSources');

function domainOf(url) {
  try {
    const u = new URL(/^https?:\/\//i.test(url) ? url : 'https://' + url);
    return u.hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return String(url || '')
      .replace(/^https?:\/\//i, '').split(/[/?#]/)[0].replace(/^www\./i, '').toLowerCase();
  }
}

const _PSL2 = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);

function labelOf(url) {
  const host = domainOf(url);
  if (!host) return '';
  if (/^\d+(\.\d+){3}$/.test(host)) return host;
  const parts = host.split('.');
  if (parts.length < 2) return host;
  let end = parts.length - 1;
  if (end > 0 && _PSL2.has(parts[end - 1]) && end - 1 > 0) end -= 1;
  return parts[end - 1] || host;
}

function normUrl(u) {
  try {
    const x = new URL(/^https?:\/\//i.test(u) ? u : 'https://' + u);
    return (x.hostname.replace(/^www\./i, '') + x.pathname.replace(/\/+$/, '')).toLowerCase();
  } catch {
    return String(u || '')
      .replace(/^https?:\/\//i, '').replace(/^www\./i, '')
      .split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase();
  }
}

function isProfileUrl(u) {
  let host = '', path = '';
  try {
    const x = new URL(/^https?:\/\//i.test(u) ? u : 'https://' + u);
    host = x.hostname.replace(/^www\./i, '').toLowerCase();
    path = x.pathname.toLowerCase();
  } catch { return false; }
  if (/(^|\.)linkedin\.com$/.test(host)) return /^\/(in|pub|profile)\//.test(path);
  if (/(^|\.)(twitter|x)\.com$/.test(host)) {
    return /^\/[a-z0-9_]{1,20}\/?$/.test(path)
      && !/^\/(home|search|explore|i|hashtag|notifications|messages)\b/.test(path);
  }
  if (/(^|\.)facebook\.com$/.test(host)) return /^\/(profile\.php|people\/|[a-z0-9.]+\/?$)/i.test(path);
  if (/(^|\.)instagram\.com$/.test(host)) {
    return /^\/[a-z0-9_.]{1,30}\/?$/.test(path) && !/^\/(p|reel|explore|accounts)\b/.test(path);
  }
  return false;
}

function extractPromptUrls(messages) {
  const set = new Set();
  const add = (t) => {
    if (!t) return;
    const m = String(t).match(/https?:\/\/[^\s<>()"'\]]+|(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[^\s<>()"'\]]*/gi);
    if (m) for (const u of m) set.add(normUrl(u));
  };
  for (const msg of (messages || [])) {
    const c = msg && msg.content;
    if (typeof c === 'string') add(c);
    else if (Array.isArray(c)) {
      for (const part of c) {
        if (typeof part === 'string') add(part);
        else if (part && typeof part.text === 'string') add(part.text);
      }
    }
  }
  return set;
}

const MAX_SOURCES = 8;

function createCollector() {
  const seen = new Map();
  const stories = new Map();
  const alias = new Map();
  let next = 1;

  function _add(url, title, span) {
    if (!url || typeof url !== 'string') return;
    const key = alias.get(normUrl(url)) || normUrl(url);
    if (!key) return;
    const had = seen.get(key);
    if (had) {
      if (!had.span && span) had.span = span;
      return;
    }
    const story = storyKey({ url, title });
    if (story && stories.has(story)) {
      alias.set(key, stories.get(story));
      const first = seen.get(stories.get(story));
      if (first && !first.span && span) first.span = span;
      return;
    }
    if (story) stories.set(story, key);
    seen.set(key, {
      n: next++,
      url,
      title: String(title || url).slice(0, 200),
      domain: domainOf(url),
      label: labelOf(url),
      span: span || null,
    });
  }

  return {
    addAnnotations(arr) {
      if (!Array.isArray(arr)) return;
      for (const a of arr) {
        const c = a && (a.url_citation || (a.type === 'url_citation' && a.url_citation));
        if (!c || !c.url) continue;
        const s = Number(c.start_index);
        const e = Number(c.end_index);
        const span = Number.isFinite(s) && Number.isFinite(e) && e > s ? { start: s, end: e } : null;
        _add(c.url, c.title, span);
      }
    },

    addUrls(arr) {
      if (!Array.isArray(arr)) return;
      for (const u of arr) {
        if (typeof u === 'string') _add(u, u, null);
        else if (u && (u.url || u.link)) _add(u.url || u.link, u.title, null);
      }
    },

    cite(list, promptUrls) {
      const urls = [];
      for (const u of Array.isArray(list) ? list : []) {
        if (!u || !u.url) continue;
        _add(u.url, u.title, null);
        urls.push(alias.get(normUrl(u.url)) || normUrl(u.url));
      }
      const shown = new Map(this.resolve(promptUrls).map((s) => [normUrl(s.url), s.n]));
      const out = [];
      for (const key of urls) {
        const n = shown.get(key);
        if (n && !out.includes(n)) out.push(n);
      }
      return out;
    },

    rawCount() { return seen.size; },

    resolve(promptUrls) {
      const out = [];
      for (const s of seen.values()) {
        if (isProfileUrl(s.url)) continue;
        if (promptUrls && promptUrls.size && promptUrls.has(normUrl(s.url))) continue;
        out.push(s);
        if (out.length >= MAX_SOURCES) break;
      }
      return out;
    },
  };
}

const MARK_RE = /\[\d{1,3}\](?!\()/;
const LINKED_RE = /\]\((https?:\/\/[^)\s]+)\)/gi;
const LINKABLE_RE = /^https?:\/\/[^\s()<>"\]\[]+$/i;
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

function sourceLinks(sources, answer) {
  const list = (Array.isArray(sources) ? sources : []).filter((s) => s && typeof s.url === 'string' && LINKABLE_RE.test(s.url));
  const text = String(answer || '');
  if (!list.length || !text.trim() || MARK_RE.test(text) || list.some((s) => s.span)) return '';
  const linked = new Set(Array.from(text.matchAll(LINKED_RE), (m) => domainOf(m[1])));
  const seen = new Set();
  const links = [];
  for (const s of list) {
    const host = domainOf(s.url);
    if (!HOST_RE.test(host) || linked.has(host) || seen.has(host)) continue;
    seen.add(host);
    links.push(`[${host}](${s.url})`);
  }
  return links.length ? `\n\n${links.join(' ')}` : '';
}

module.exports = {
  createCollector, extractPromptUrls, sourceLinks,
  domainOf, labelOf, normUrl, isProfileUrl,
  MAX_SOURCES,
};
