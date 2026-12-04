'use strict';

const PLACE_RE = /\b(museum|restaurant|hotel|cafe|bar(?!\s*(?:charts?|graphs?|plots?|diagrams?|lines?\b))|shop|store|park|beach|landmark|building|campus|gallery|theater|cinema|zoo|aquarium|airport|church|cathedral|temple|monument|bridge|tower|stadium|arena|library|garden|resort|brewery|winery)\b|what does .{3,40} look like/i;

const ONLY_TOOLS_RE = /\b(?:only|just)\s+(?:use\s+|using\s+)?(?:the\s+|my\s+|our\s+)?([\w.-]{2,40})\s+tools?\b/i;
const WEB_WORDS = new Set(['web', 'search', 'internet', 'online', 'browser', 'google']);

function _escape(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function namesSource(command, sources) {
  const c = String(command || '').slice(0, 2000);
  const only = c.match(ONLY_TOOLS_RE);
  if (only && !WEB_WORDS.has(only[1].toLowerCase())) return true;
  for (const s of Array.isArray(sources) ? sources : []) {
    const n = String((s && s.name) || '').trim();
    if (n.length < 3) continue;
    if (new RegExp(`(?:^|[^\\w])${_escape(n)}(?:[^\\w]|$)`, 'i').test(c)) return true;
  }
  return false;
}

module.exports = { namesSource, PLACE_RE };
