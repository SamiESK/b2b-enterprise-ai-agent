'use strict';
/**
 * citations — ONE shape for web sources, whichever provider produced them.
 *
 * ── THE PROBLEM THIS SOLVES ─────────────────────────────────────────────────
 * Two providers, two completely different citation contracts:
 *
 *   PERPLEXITY / SONAR returns a top-level `citations` array of URLs and refers
 *   to them in the prose as [1], [2], [3]. The number IS the link, so placement
 *   is wherever the marker sits.
 *
 *   THE OPENROUTER WEB PLUGIN (Claude/GPT/Gemini + web) returns `url_citation`
 *   annotations carrying CHARACTER OFFSETS into the answer, and those models
 *   generally write no markers at all. The offset IS the link, and there is no
 *   number anywhere.
 *
 * The clients used to understand only the first, so every answer from the second
 * fetched sources, filtered them, streamed them — and rendered nothing at all.
 *
 * ── AND THE BUG THAT MATTERED MORE ──────────────────────────────────────────
 * Sources were collected in provider order, then FILTERED (profile pages,
 * URLs echoed back out of our own prompt), and the client resolved a marker by
 * doing `list[n - 1]`. Filtering renumbers the list. Drop source 1 and every
 * marker after it shifts by one, so `[3]` renders the favicon of what the model
 * called [4] — a confident, wrong attribution, which is worse than no chip.
 *
 * SO NOTHING IS EVER RENUMBERED. Each source carries `n`, the provider's own
 * 1-based position, and the client resolves BY THAT NUMBER. A dropped source
 * leaves a hole; the marker over that hole finds nothing and stays a plain
 * number, which is the honest outcome. Order can never drift from meaning
 * because position is no longer what carries meaning.
 */

/** Host without `www.`, lowercased. '' when the URL is unparseable. */
function domainOf(url) {
  try {
    const u = new URL(/^https?:\/\//i.test(url) ? url : 'https://' + url);
    return u.hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return String(url || '')
      .replace(/^https?:\/\//i, '').split(/[/?#]/)[0].replace(/^www\./i, '').toLowerCase();
  }
}

/** Second-level domains that are really public suffixes — `bbc.co.uk`'s `co`
 *  carries no more meaning than the `uk`. Kept small on purpose: this is a
 *  legibility trim, not a public-suffix implementation. */
const _PSL2 = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);

/**
 * The name a reader recognises: `coinmarketcap.com` → `coinmarketcap`,
 * `news.bbc.co.uk` → `bbc`, `en.wikipedia.org` → `wikipedia`.
 *
 * The TLD adds width and says nothing — every source is a website. What the eye
 * is actually matching on is the middle label, so that is all that is kept.
 */
function labelOf(url) {
  const host = domainOf(url);
  if (!host) return '';
  if (/^\d+(\.\d+){3}$/.test(host)) return host;      // a bare IP has no name to find
  const parts = host.split('.');
  if (parts.length < 2) return host;
  let end = parts.length - 1;                          // drop the TLD
  if (end > 0 && _PSL2.has(parts[end - 1]) && end - 1 > 0) end -= 1;   // …and `co.uk`'s `co`
  return parts[end - 1] || host;
}

/** Host + path, lowercased, no scheme/www/trailing slash — the identity used to
 *  tell "the model cited this" from "we put this in the prompt ourselves". */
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

/**
 * A personal social-profile page.
 *
 * Never a legitimate citation for an answer: when one appears it is the model
 * echoing the user's own identity back out of the context we injected. Dropping
 * these is the single most common filter, which is exactly why the renumbering
 * bug above bit so often.
 */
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

/**
 * Every URL present in an OUTGOING prompt (system prompt, injected memory,
 * screen context, chat history), normalised. A "citation" that only echoes one
 * of these is our own context handed back, e.g. the user's LinkedIn pulled from
 * stored memory, not something the web search found. Takes OpenAI-format
 * messages; content may be a string or an array of strings / {text} parts.
 */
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

/** How many sources one answer may carry. Past this the line is unreadable and
 *  the tail is noise; markers beyond it stay plain numbers. */
const MAX_SOURCES = 8;

/**
 * Collects citations from both providers and hands back ONE ordered list.
 *
 * Deduped BY URL, because both providers repeat a source they cite twice — and
 * the first occurrence keeps the number, so the marker still resolves.
 */
function createCollector() {
  /** normalised URL → the source record. Insertion-ordered, and `n` is assigned
   *  on FIRST sight so it survives everything that happens afterwards. */
  const seen = new Map();
  let next = 1;

  function _add(url, title, span) {
    if (!url || typeof url !== 'string') return;
    const key = normUrl(url);
    if (!key) return;
    const had = seen.get(key);
    if (had) {
      // A repeat that finally carries a span is worth more than the first
      // mention without one — the span is what places the chip.
      if (!had.span && span) had.span = span;
      return;
    }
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
    /** OpenRouter `url_citation` annotations — the offsets are the placement. */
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

    /** Perplexity/Sonar's top-level `citations` — position is the placement,
     *  via the [N] markers the model wrote into the prose. */
    addUrls(arr) {
      if (!Array.isArray(arr)) return;
      for (const u of arr) {
        if (typeof u === 'string') _add(u, u, null);
        else if (u && (u.url || u.link)) _add(u.url || u.link, u.title, null);
      }
    },

    /** Everything captured, before any filtering. Diagnostics only. */
    rawCount() { return seen.size; },

    /**
     * The list the client gets.
     *
     * `promptUrls` is every URL we put INTO the prompt (memory, screen context,
     * history) — a "citation" that merely echoes one of those is the model
     * quoting us back at ourselves, not a source it found.
     *
     * NOTE WHAT IS NOT HAPPENING HERE: nothing is renumbered. The cap and both
     * filters remove entries and leave their numbers unused.
     */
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

module.exports = {
  createCollector, extractPromptUrls,
  domainOf, labelOf, normUrl, isProfileUrl,
  MAX_SOURCES,
};
