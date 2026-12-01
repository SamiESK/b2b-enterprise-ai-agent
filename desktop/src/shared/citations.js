// ── Inline favicon chips ─────────────────────────────────────────────────────
//
// A citation sits at the END OF THE POINT IT BACKS, and the favicon does the
// identifying — so attribution happens inside the sentence and there is no
// source list at all. Cheapest thing to read: you never look away from the prose
// to resolve a number.
//
// ── WHAT THIS REPLACED ──────────────────────────────────────────────────────
// `sources-row.js`, which had three problems and only one of them was styling:
//
//  · It resolved a marker with `list[n - 1]`. The server FILTERS sources
//    (profile pages, URLs echoed out of our own prompt), and filtering
//    renumbers a list — so `[3]` rendered the favicon of what the model called
//    [4]. A confident wrong attribution, which is worse than none.
//  · It understood only numbered markers. The OpenRouter web plugin cites by
//    CHARACTER OFFSET and writes no markers, so those answers rendered nothing
//    at all despite having sources.
//  · Its bottom "Sources" row (`buildSourcesRow`) was never called by anything.
//
// The server now hands both providers to us in one shape (server/citations.js):
// `{ n, url, title, domain, label, span }` — `n` is the provider's OWN number
// and is never renumbered, `span` is a character range when the provider gave
// one. So a source is placed by its span if it has one, else by its marker. A
// marker with no matching source never shows as a bare number: see
// `_unmatched` below.

/** Host without `www.`. Mirrors server/citations.js `domainOf`. */
function _domainOf(url) {
  try {
    const u = new URL(/^https?:\/\//i.test(url) ? url : 'https://' + url);
    return u.hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return String(url || '')
      .replace(/^https?:\/\//i, '').split(/[/?#]/)[0].replace(/^www\./i, '').toLowerCase();
  }
}

const _PSL2 = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);

/** The recognisable name, TLD stripped. Mirrors server/citations.js `labelOf`. */
function _labelOf(url) {
  const host = _domainOf(url);
  if (!host || /^\d+(\.\d+){3}$/.test(host)) return host;
  const parts = host.split('.');
  if (parts.length < 2) return host;
  let end = parts.length - 1;
  if (end > 0 && _PSL2.has(parts[end - 1]) && end - 1 > 0) end -= 1;
  return parts[end - 1] || host;
}

/**
 * Accept what the server ACTUALLY sent, whichever version it is.
 *
 * THE CLIENT AND THE SERVER SHIP SEPARATELY, and this renderer forgot it. The
 * new server sends `{ n, url, title, domain, label, span }`; every server older
 * than that sends `{ url, title }` and nothing else. Keying strictly on `n`
 * meant a desktop build pointed at a not-yet-deployed API resolved NOTHING and
 * left every citation as a bare superscript — the exact silent-disappearance
 * this rewrite existed to end, reintroduced one layer up.
 *
 * So a missing `n` falls back to the source's POSITION, which is precisely what
 * the old contract meant: the old server sent its filtered list and the old
 * client read `list[n - 1]`. That inherits the old renumbering weakness on an
 * old server — but only there, and it is strictly better than rendering
 * nothing. A server that sends `n` is always believed over position.
 */
function _normalize(sources) {
  return (Array.isArray(sources) ? sources : [])
    .filter((s) => s && s.url)
    .map((s, i) => ({
      ...s,
      n: Number.isFinite(s.n) ? s.n : i + 1,
      domain: s.domain || _domainOf(s.url),
      label: s.label || _labelOf(s.url),
      span: s.span && Number.isFinite(s.span.end) ? s.span : null,
    }));
}

/** A source's number → the source. Built once per answer. */
function _byNumber(sources) {
  const m = new Map();
  sources.forEach((s) => { if (!m.has(s.n)) m.set(s.n, s); });
  return m;
}

/** A source's DOMAIN → the source, for the `[coinmarketcap.com]` marker shape
 *  and for bare-domain links. First one wins, same as the number map. */
function _byDomain(sources) {
  const m = new Map();
  sources.forEach((s) => { if (s.domain && !m.has(s.domain)) m.set(s.domain, s); });
  return m;
}

/**
 * A marker the source list cannot back.
 *
 * THE BARE NUMBER IS GONE. It used to stay as a readable superscript on the
 * theory that a number was more honest than a guess, and in practice it read
 * as a broken citation: "typically 8am to 2pm¹¹", an 11 pointing at nothing,
 * next to a proper favicon chip. Guessing is still wrong (that is the
 * misattribution this file exists to prevent), so a NUMBER with no source is
 * simply dropped. A NAMED SITE is different: `[zillow.com]` tells us exactly
 * which site the model meant, so it becomes a chip from the domain alone,
 * linking to that site rather than to a page we were never given.
 *
 * Returns a source for a named site, or null after removing the marker.
 */
function _unmatched(sup) {
  const host = sup.dataset && sup.dataset.host;
  const domain = host ? _domainOf(host) : '';
  if (domain && /\.[a-z]{2,}$/i.test(domain)) {
    return { n: `host:${domain}`, url: `https://${domain}`, title: domain, domain, label: _labelOf(domain), span: null };
  }
  sup.remove();
  return null;
}

/** Resolve one `<sup class="qm-cite">` — by domain when the model named one,
 *  else by the provider's number. */
function _srcForSup(sup, byN, byDom) {
  const host = sup.dataset && sup.dataset.host;
  if (host) return byDom.get(host) || byDom.get(_domainOf(host)) || null;
  const n = parseInt((sup.dataset && sup.dataset.n) || sup.textContent, 10);
  return n ? (byN.get(n) || null) : null;
}

// ── the favicon ──────────────────────────────────────────────────────────────

/** DuckDuckGo's icon service — privacy-friendlier than Google's, and allowed by
 *  our CSP (`img-src` includes https:). */
export function faviconUrl(domain) {
  return domain ? `https://icons.duckduckgo.com/ip3/${domain}.ico` : '';
}

/** A stable hue per domain, so a site's fallback tile is the same colour every
 *  time you see it — the tile is doing recognition work too. */
function _hue(domain) {
  let h = 0;
  for (let i = 0; i < domain.length; i++) h = (h * 31 + domain.charCodeAt(i)) % 360;
  return h;
}

/**
 * Relative luminance of an HSL plate, and the glyph colour that survives on it.
 *
 * NOT DECORATIVE. A white letter on an amber tile measures about 2.02:1 — it
 * fails contrast outright. Above roughly 0.35 luminance the glyph has to go
 * dark, so the letter is legible on yellows and light greens as well as on the
 * blues where white happens to work.
 */
function _plateInk(hue, sat = 0.62, light = 0.46) {
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c / 2;
  const seg = Math.floor(hue / 60) % 6;
  const rgb = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][seg];
  const lin = rgb.map((v) => {
    const s = v + m;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  const L = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  return L > 0.35 ? '#0b0b0f' : '#ffffff';
}

/**
 * A favicon tile that always shows SOMETHING.
 *
 * The `<img>` swaps itself for a letter plate when the icon 404s or the network
 * is down — a citation chip with an empty hole in it reads as broken, and the
 * whole design rests on the favicon carrying the recognition.
 */
function _favicon(doc, src, cls) {
  const domain = (src && src.domain) || '';
  const img = doc.createElement('img');
  img.className = cls;
  img.alt = '';
  img.loading = 'lazy';
  img.referrerPolicy = 'no-referrer';
  img.src = faviconUrl(domain);
  img.addEventListener('error', () => {
    const hue = _hue(domain);
    const plate = doc.createElement('span');
    plate.className = cls + ' qm-fav-letter';
    plate.style.background = `hsl(${hue} 62% 46%)`;
    plate.style.color = _plateInk(hue);
    plate.textContent = (domain[0] || '?').toUpperCase();
    img.replaceWith(plate);
  }, { once: true });
  return img;
}

function _openExternal(url) {
  try { if (window.stripAPI?.openExternalUrl) return window.stripAPI.openExternalUrl(url); } catch { /* next */ }
  try { if (window.electronAPI?.openExternalUrl) return window.electronAPI.openExternalUrl(url); } catch { /* next */ }
  try { window.open(url, '_blank', 'noopener'); } catch { /* nothing left to try */ }
}

/** What a screen reader gets for one source. NOT a `title` attribute: the
 *  native tooltip is an opaque black bar that covers the sentence it is
 *  explaining, and on a merged chip it dumps three page titles onto one line. */
function _label(s) {
  return (s.title && s.title !== s.url) ? `${s.domain} — ${s.title}` : s.domain;
}

/**
 * One chip for one or more sources backing the same point.
 *
 * ── THE CHIP OPENS; IT DOES NOT SUMMON ANYTHING ─────────────────────────────
 * A merged chip is a stack of favicons, which is enough to see THAT a point is
 * corroborated and not enough to act on it. The first attempt at closing that
 * gap was a hover card — a floating list of rows — and a list is the wrong
 * object: it is a second surface appearing over the answer, and it has to be
 * positioned, dismissed, and kept from being clipped by two scroll containers.
 *
 * So the chip itself stretches instead. Each source is ALREADY its own `<a>`
 * inside it; hovering just gives their names room, separates the overlapped
 * favicons, and turns each into a target you can hit. Nothing appears, nothing
 * is positioned, nothing can be clipped — the thing you were already looking at
 * simply gets wider.
 *
 * `bare` (past three citations) hides the names at rest for the reason the
 * design gives: labels crowd the line. Hover brings them back, so a bare chip
 * is still identifiable — it just is not shouting.
 */
function _chip(doc, list, bare) {
  const chip = doc.createElement('span');
  // `multi` vs `solo` rather than `pair`: the count decides whether the names
  // are hidden at rest and whether the favicons overlap, and it is not always 2.
  chip.className = 'ichip' + (bare ? ' bare' : '') + (list.length > 1 ? ' multi' : ' solo');
  // Four is the ceiling. Merged runs are almost always two or three; a stack
  // past four stops reading as "a few sources" and starts reading as a smudge,
  // and its expanded width would break the line it sits in.
  list.slice(0, 4).forEach((s) => {
    const a = doc.createElement('a');
    a.className = 'isrc';
    a.href = s.url;
    a.rel = 'noreferrer';
    a.setAttribute('aria-label', _label(s));
    a.appendChild(_favicon(doc, s, 'fav'));
    const dom = doc.createElement('span');
    dom.className = 'dom';
    dom.textContent = s.label || s.domain;
    a.appendChild(dom);
    a.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      _openExternal(s.url);
    });
    chip.appendChild(a);
  });
  return chip;
}

/**
 * Wrap the point, its chip and any trailing punctuation in one nowrap box.
 *
 * REQUIRED, not cosmetic. The chip is an atomic inline box, so the browser takes
 * a break opportunity AFTER it and orphans the trailing comma onto the next
 * line. `white-space: nowrap` on the chip itself does NOT fix that — the break
 * is after the chip, not inside it — so the figure, the chip and the punctuation
 * have to share one nowrap parent. Sentence-ending periods included.
 */
const _TRAILING_PUNCT = /^[.,;:!?)\]]+/;

function _wrapClaim(doc, textNode, at, chip) {
  const text = textNode.nodeValue;
  // The last unbroken run before the marker — the figure or word being cited.
  const before = text.slice(0, at);
  const claimStart = Math.max(0, before.replace(/\s+$/, '').lastIndexOf(' ') + 1);
  const lead = text.slice(0, claimStart);
  const claimText = before.slice(claimStart);

  // …and whatever punctuation immediately follows the marker.
  const after = text.slice(at);
  const punct = (after.match(_TRAILING_PUNCT) || [''])[0];
  const tail = after.slice(punct.length);

  const claim = doc.createElement('span');
  claim.className = 'claim';
  if (claimText) claim.appendChild(doc.createTextNode(claimText));
  claim.appendChild(chip);
  if (punct) claim.appendChild(doc.createTextNode(punct));

  const frag = doc.createDocumentFragment();
  if (lead) frag.appendChild(doc.createTextNode(lead));
  frag.appendChild(claim);
  if (tail) frag.appendChild(doc.createTextNode(tail));
  textNode.replaceWith(frag);
}

/**
 * How many DISTINCT sources this answer actually cites.
 *
 * Not `sources.length` — the server hands over everything it collected, and the
 * model usually names fewer. Deciding labelled-vs-bare from the list length
 * therefore stripped the names off answers with three visible citations and
 * five available sources.
 */
function _citedCount(rootEl, byN, byDom) {
  const seen = new Set();
  try {
    rootEl.querySelectorAll('sup.qm-cite').forEach((sup) => {
      const s = _srcForSup(sup, byN, byDom);
      if (s) seen.add(s.n);
    });
    rootEl.querySelectorAll('a[href]').forEach((a) => {
      const t = (a.textContent || '').trim();
      if (!/^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+\/?$/i.test(t)) return;
      const s = byDom.get(_domainOf(a.getAttribute('href') || t));
      if (s) seen.add(s.n);
    });
  } catch { /* an unreadable tree just means the default */ }
  return seen.size;
}

/**
 * Turn an answer's citations into inline chips.
 *
 * Idempotent: a container already carrying chips is left alone, because both the
 * strip and the overlay can be handed the same bubble twice (the sources event
 * and finalize race each other, deliberately).
 */
export function renderCitations(rootEl, sources) {
  const list = _normalize(sources);
  if (!rootEl) return 0;
  const doc = rootEl.ownerDocument || document;
  // Chips made from links alone (`from-link`, below) do not count as "already
  // cited": sources can land AFTER finalize, and that pass must still run.
  try { if (rootEl.querySelector('.ichip:not(.from-link)')) return 0; } catch { return 0; }
  // NO SOURCES: only the links can be chips. A number stays put, since its
  // source may be a moment behind (the sources event races finalize).
  if (!list.length) return _chipLinks(doc, rootEl);

  const byN = _byNumber(list);
  const byDom = _byDomain(list);

  // ── labelled, or bare? ───────────────────────────────────────────────────
  // Counted from the citations the answer ACTUALLY MAKES, not from the sources
  // we happen to hold. The server routinely hands over more than the model
  // cites — five sources for three mentions in the field — and keying off the
  // list length stripped the labels from an answer that had comfortable room
  // for them.
  const bare = _citedCount(rootEl, byN, byDom) > 3;
  let placed = 0;

  // ── markers first: [1], [2] (Perplexity/Sonar) ─────────────────────────────
  // `renderMarkdown` already turned them into <sup class="qm-cite" data-n>.
  let sups;
  try { sups = Array.from(rootEl.querySelectorAll('sup.qm-cite')); } catch { sups = []; }
  const cited = new Set();
  for (let i = 0; i < sups.length; i++) {
    const sup = sups[i];
    // Still inside THIS answer, not "attached to the page": a reopened chat
    // builds its bubble off-page and cites it before inserting it, where every
    // node reads isConnected=false. Checking that skipped every marker, and
    // reopened chats showed bare numbers instead of chips. What this guards is
    // a marker merged into its neighbour's chip and removed above.
    if (!rootEl.contains(sup)) continue;
    // NO MATCH NEVER MEANS "GUESS". The number was filtered out, or the model
    // invented it: it is dropped, and a named site becomes its own chip
    // (`_unmatched`). Snapping to the nearest source is exactly the
    // misattribution this rewrite removed.
    const src = _srcForSup(sup, byN, byDom) || _unmatched(sup);
    if (!src) continue;

    // Adjacent markers — [1][2] — back the SAME point, so they become one chip
    // with two favicons rather than two chips fighting for the same spot.
    const group = [src];
    while (i + 1 < sups.length) {
      const nxt = sups[i + 1];
      const between = nxt.previousSibling === sup;
      const ns = _srcForSup(nxt, byN, byDom);
      if (!between || !ns || group.some((g) => g.n === ns.n)) break;
      group.push(ns);
      nxt.remove();
      i++;
    }
    group.forEach((s) => cited.add(s.n));

    const chip = _chip(doc, group, bare);
    // The marker's own text node is gone, so the claim is whatever precedes it.
    const prev = sup.previousSibling;
    if (prev && prev.nodeType === 3) {
      const t = prev.nodeValue;
      const claimStart = Math.max(0, t.replace(/\s+$/, '').lastIndexOf(' ') + 1);
      const claim = doc.createElement('span');
      claim.className = 'claim';
      const claimText = t.slice(claimStart);
      if (claimText) claim.appendChild(doc.createTextNode(claimText));
      claim.appendChild(chip);
      // Trailing punctuation lives in the NEXT node — pull it in.
      const next = sup.nextSibling;
      if (next && next.nodeType === 3) {
        const punct = (next.nodeValue.match(_TRAILING_PUNCT) || [''])[0];
        if (punct) {
          claim.appendChild(doc.createTextNode(punct));
          next.nodeValue = next.nodeValue.slice(punct.length);
        }
      }
      prev.nodeValue = t.slice(0, claimStart);
      sup.replaceWith(claim);
    } else {
      const claim = doc.createElement('span');
      claim.className = 'claim';
      claim.appendChild(chip);
      sup.replaceWith(claim);
    }
    placed++;
  }

  // ── then spans: character offsets (the OpenRouter web plugin) ─────────────
  // Placed back-to-front so an earlier insertion never invalidates a later
  // offset. Only sources that no marker already used, so a provider sending
  // both does not cite itself twice.
  const spanned = list
    .filter((s) => s.span && !cited.has(s.n))
    .sort((a, b) => b.span.end - a.span.end);
  if (spanned.length) placed += _placeBySpan(doc, rootEl, spanned, bare);

  // ── and finally: bare domain LINKS ────────────────────────────────────────
  placed += _placeByAnchor(doc, rootEl, list, cited, bare);
  // …including ones naming a site we were handed no source for. Never a site
  // a marker already cited: one point, one attribution.
  const citedDomains = new Set(list.filter((x) => cited.has(x.n)).map((x) => x.domain));
  placed += _chipLinks(doc, rootEl, citedDomains);

  return placed;
}

// A bare hostname and nothing else: the citation signature of a link.
const _BARE_HOST = /^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+\/?$/i;

/**
 * A link whose text is a bare domain IS a citation, whether or not the
 * provider listed it: "…according to CoinDesk. finviz.com" rendered as the
 * browser's own blue underlined link in the middle of an answer that had no
 * sources at all, and chats show sites as favicon chips. The same rule the
 * bracketed `[zillow.com]` marker follows (`_unmatched`): the named site is
 * the source, and the chip links where the link did.
 *
 * Only when the link goes to the site its text names. `[google.com](evil.com)`
 * keeps being a link, so a chip never vouches for somewhere it does not go.
 */
function _chipLinks(doc, rootEl, skipDomains = new Set()) {
  let anchors;
  try { anchors = Array.from(rootEl.querySelectorAll('a[href]')); } catch { return 0; }
  const own = (a) => {
    if (!rootEl.contains(a) || a.closest('.ichip')) return null;
    const text = (a.textContent || '').trim();
    const href = a.getAttribute('href') || '';
    if (!_BARE_HOST.test(text) || !/^https?:\/\//i.test(href)) return null;
    const named = _domainOf(text);
    const goes = _domainOf(href);
    if (!named || !(goes === named || goes.endsWith(`.${named}`))) return null;
    if (skipDomains.has(goes) || skipDomains.has(named)) return null;
    return { n: `link:${goes}`, url: href, title: goes, domain: goes, label: _labelOf(goes), span: null };
  };
  const bare = anchors.filter(own).length > 3;
  let placed = 0;
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    const src = own(a);
    if (!src) continue;
    // A run of them backs one point: one chip, as with markers.
    const group = [src];
    while (i + 1 < anchors.length && anchors[i + 1].previousSibling === a) {
      const ns = own(anchors[i + 1]);
      if (!ns || group.some((g) => g.n === ns.n)) break;
      group.push(ns);
      anchors[i + 1].remove();
      i++;
    }
    const chip = _chip(doc, group, bare || group.length > 1);
    chip.classList.add('from-link');
    _replaceWithClaim(doc, a, chip);
    placed++;
  }
  return placed;
}

/** Put `chip` where `node` was, with the word before it and the punctuation
 *  after it, in one nowrap claim (see `_wrapClaim`). */
function _replaceWithClaim(doc, node, chip) {
  const prev = node.previousSibling;
  const claim = doc.createElement('span');
  claim.className = 'claim';
  if (prev && prev.nodeType === 3) {
    const t = prev.nodeValue;
    const at = Math.max(0, t.replace(/\s+$/, '').lastIndexOf(' ') + 1);
    const claimText = t.slice(at);
    if (claimText) claim.appendChild(doc.createTextNode(claimText));
    prev.nodeValue = t.slice(0, at);
  }
  claim.appendChild(chip);
  const next = node.nextSibling;
  if (next && next.nodeType === 3) {
    const punct = (next.nodeValue.match(_TRAILING_PUNCT) || [''])[0];
    if (punct) {
      claim.appendChild(doc.createTextNode(punct));
      next.nodeValue = next.nodeValue.slice(punct.length);
    }
  }
  node.replaceWith(claim);
}

/**
 * The third citation shape: the model writes its sources as ordinary markdown
 * links whose text is the bare domain, run together at the end of the answer.
 *
 * `[google.com](…)[coinmarketcap.com](…)[coindesk.com](…)` renders as three
 * adjacent anchors and reads as one unbroken word —
 * "CoinDesk.google.comcoinmarketcap.comcoindesk.com". Perplexity picks this
 * shape or the [N] one seemingly at whim, so handling only markers meant the
 * answer's attribution was a wall of glued-together hostnames.
 *
 * Only anchors whose text is a BARE DOMAIN and whose URL is one we were handed
 * as a source are touched — a real prose link keeps being a link.
 */
function _placeByAnchor(doc, rootEl, list, cited, bare) {
  const byDomain = _byDomain(list);

  let anchors;
  try { anchors = Array.from(rootEl.querySelectorAll('a[href]')); } catch { return 0; }
  let placed = 0;

  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    if (!rootEl.contains(a) || a.classList.contains('ichip')) continue;
    const text = (a.textContent || '').trim();
    // A bare hostname and nothing else — that is the citation signature.
    if (!/^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+\/?$/i.test(text)) continue;
    const src = byDomain.get(_domainOf(a.getAttribute('href') || text))
      || byDomain.get(_domainOf(text));
    if (!src || cited.has(src.n)) continue;

    // A RUN of them backs the same point, so they merge into one chip — the
    // same rule adjacent [N][N] markers follow.
    const group = [src];
    while (i + 1 < anchors.length) {
      const nxt = anchors[i + 1];
      // Against `a`, NOT the previous loop index: removing one collapses the
      // next onto `a` directly, so comparing to the node we just deleted breaks
      // the chain after two and leaves the third stranded as its own chip.
      if (nxt.previousSibling !== a) break;
      const nTxt = (nxt.textContent || '').trim();
      const nSrc = byDomain.get(_domainOf(nxt.getAttribute('href') || nTxt));
      if (!nSrc || cited.has(nSrc.n) || group.some((g) => g.n === nSrc.n)) break;
      group.push(nSrc);
      nxt.remove();
      i++;
    }
    group.forEach((g) => cited.add(g.n));

    const chip = _chip(doc, group, bare || group.length > 1);
    const prev = a.previousSibling;
    const claim = doc.createElement('span');
    claim.className = 'claim';
    if (prev && prev.nodeType === 3) {
      const t = prev.nodeValue;
      const at = Math.max(0, t.replace(/\s+$/, '').lastIndexOf(' ') + 1);
      const claimText = t.slice(at);
      if (claimText) claim.appendChild(doc.createTextNode(claimText));
      prev.nodeValue = t.slice(0, at);
    }
    claim.appendChild(chip);
    const next = a.nextSibling;
    if (next && next.nodeType === 3) {
      const punct = (next.nodeValue.match(_TRAILING_PUNCT) || [''])[0];
      if (punct) {
        claim.appendChild(doc.createTextNode(punct));
        next.nodeValue = next.nodeValue.slice(punct.length);
      }
    }
    a.replaceWith(claim);
    placed++;
  }
  return placed;
}

/**
 * Drop a chip at each source's `end` offset.
 *
 * The offsets are into the MODEL'S plain-text answer while the DOM holds
 * rendered markdown, so they can only ever be close, not exact. The chip is
 * snapped to the end of the word the offset lands in — which is where it
 * belongs anyway: at the end of the point, not mid-syllable.
 */
function _placeBySpan(doc, rootEl, spanned, bare) {
  let placed = 0;
  for (const src of spanned) {
    // RE-WALKED PER SOURCE, not walked once. `_wrapClaim` REPLACES the text node
    // it edits with a fragment, so every entry in a cached list goes stale the
    // moment one chip lands — which silently dropped the second citation in any
    // answer whose prose was a single text node.
    //
    // Re-walking is safe because the walk skips `.ichip`: the chip's own domain
    // label is the only text this adds, and it is never counted. Offsets stay
    // exactly what the model measured, and we go back-to-front so earlier
    // targets are untouched by later ones anyway.
    const nodes = _textNodes(doc, rootEl);
    if (!nodes.total) break;
    const want = Math.min(Math.max(0, src.span.end), nodes.total);
    const hit = nodes.list.find((e) => want >= e.start && want <= e.start + e.node.nodeValue.length);
    if (!hit || !rootEl.contains(hit.node)) continue;
    let at = want - hit.start;
    // Snap forward to the end of the word, so a chip never lands inside one.
    const v = hit.node.nodeValue;
    while (at < v.length && !/\s/.test(v[at]) && !_TRAILING_PUNCT.test(v[at])) at++;
    _wrapClaim(doc, hit.node, at, _chip(doc, [src], bare));
    placed++;
  }
  return placed;
}

/** Every text node of the answer's prose, with its running offset. Code spans
 *  and already-placed chips are excluded — the first because a citation inside
 *  `arr[2]` would be nonsense, the second so the chips' own labels never shift
 *  the offsets of the citations still to be placed. */
function _textNodes(doc, rootEl) {
  const list = [];
  let total = 0;
  let walker;
  try {
    walker = doc.createTreeWalker(rootEl, 4 /* SHOW_TEXT */, {
      acceptNode(n) {
        const p = n.parentElement;
        if (!p || p.closest('code, pre, .ichip')) return 2 /* REJECT */;
        return 1 /* ACCEPT */;
      },
    });
  } catch { return { list, total }; }
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    list.push({ node: n, start: total });
    total += n.nodeValue.length;
  }
  return { list, total };
}
