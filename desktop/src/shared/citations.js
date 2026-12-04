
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

function _labelOf(url) {
  const host = _domainOf(url);
  if (!host || /^\d+(\.\d+){3}$/.test(host)) return host;
  const parts = host.split('.');
  if (parts.length < 2) return host;
  let end = parts.length - 1;
  if (end > 0 && _PSL2.has(parts[end - 1]) && end - 1 > 0) end -= 1;
  return parts[end - 1] || host;
}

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

function _byNumber(sources) {
  const m = new Map();
  sources.forEach((s) => { if (!m.has(s.n)) m.set(s.n, s); });
  return m;
}

function _byDomain(sources) {
  const m = new Map();
  sources.forEach((s) => { if (s.domain && !m.has(s.domain)) m.set(s.domain, s); });
  return m;
}

function _unmatched(sup) {
  const host = sup.dataset && sup.dataset.host;
  const domain = host ? _domainOf(host) : '';
  if (domain && /\.[a-z]{2,}$/i.test(domain)) {
    return { n: `host:${domain}`, url: `https://${domain}`, title: domain, domain, label: _labelOf(domain), span: null };
  }
  sup.remove();
  return null;
}

function _srcForSup(sup, byN, byDom) {
  const host = sup.dataset && sup.dataset.host;
  if (host) return byDom.get(host) || byDom.get(_domainOf(host)) || null;
  const n = parseInt((sup.dataset && sup.dataset.n) || sup.textContent, 10);
  return n ? (byN.get(n) || null) : null;
}


export function faviconUrl(domain) {
  return domain ? `https://icons.duckduckgo.com/ip3/${domain}.ico` : '';
}

function _hue(domain) {
  let h = 0;
  for (let i = 0; i < domain.length; i++) h = (h * 31 + domain.charCodeAt(i)) % 360;
  return h;
}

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
  try { if (window.stripAPI?.openExternalUrl) return window.stripAPI.openExternalUrl(url); } catch { }
  try { if (window.electronAPI?.openExternalUrl) return window.electronAPI.openExternalUrl(url); } catch { }
  try { window.open(url, '_blank', 'noopener'); } catch { }
}

function _label(s) {
  return (s.title && s.title !== s.url) ? `${s.domain} — ${s.title}` : s.domain;
}

function _chip(doc, list, bare) {
  const chip = doc.createElement('span');
  chip.className = 'ichip' + (bare ? ' bare' : '') + (list.length > 1 ? ' multi' : ' solo');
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

const _TRAILING_PUNCT = /^[.,;:!?)\]]+/;

function _wrapClaim(doc, textNode, at, chip) {
  const text = textNode.nodeValue;
  const before = text.slice(0, at);
  const claimStart = Math.max(0, before.replace(/\s+$/, '').lastIndexOf(' ') + 1);
  const lead = text.slice(0, claimStart);
  const claimText = before.slice(claimStart);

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
  } catch { }
  return seen.size;
}

export function renderCitations(rootEl, sources) {
  const list = _normalize(sources);
  if (!rootEl) return 0;
  const doc = rootEl.ownerDocument || document;
  try { if (rootEl.querySelector('.ichip:not(.from-link)')) return 0; } catch { return 0; }
  if (!list.length) return _chipLinks(doc, rootEl);

  const byN = _byNumber(list);
  const byDom = _byDomain(list);

  const bare = _citedCount(rootEl, byN, byDom) > 3;
  let placed = 0;

  let sups;
  try { sups = Array.from(rootEl.querySelectorAll('sup.qm-cite')); } catch { sups = []; }
  const cited = new Set();
  for (let i = 0; i < sups.length; i++) {
    const sup = sups[i];
    if (!rootEl.contains(sup)) continue;
    const src = _srcForSup(sup, byN, byDom) || _unmatched(sup);
    if (!src) continue;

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
    const prev = sup.previousSibling;
    if (prev && prev.nodeType === 3) {
      const t = prev.nodeValue;
      const claimStart = Math.max(0, t.replace(/\s+$/, '').lastIndexOf(' ') + 1);
      const claim = doc.createElement('span');
      claim.className = 'claim';
      const claimText = t.slice(claimStart);
      if (claimText) claim.appendChild(doc.createTextNode(claimText));
      claim.appendChild(chip);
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

  const spanned = list
    .filter((s) => s.span && !cited.has(s.n))
    .sort((a, b) => b.span.end - a.span.end);
  if (spanned.length) placed += _placeBySpan(doc, rootEl, spanned, bare);

  placed += _placeByAnchor(doc, rootEl, list, cited, bare);
  const citedDomains = new Set(list.filter((x) => cited.has(x.n)).map((x) => x.domain));
  placed += _chipLinks(doc, rootEl, citedDomains);
  if (!placed) placed += _sourceRow(doc, rootEl, list);

  return placed;
}

function _sourceRow(doc, rootEl, list) {
  const unique = Array.from(_byDomain(list.filter((s) => /^https?:\/\//i.test(s.url))).values());
  if (!unique.length) return 0;
  const row = doc.createElement('div');
  row.className = 'qm-src-row';
  row.style.cssText = 'margin-top:6px;display:flex;flex-wrap:wrap;gap:4px';
  for (let i = 0; i < unique.length; i += 4) {
    const chip = _chip(doc, unique.slice(i, i + 4), unique.length > 3);
    chip.classList.add('row');
    row.appendChild(chip);
  }
  rootEl.appendChild(row);
  return 1;
}

const _BARE_HOST = /^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+\/?$/i;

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

function _placeByAnchor(doc, rootEl, list, cited, bare) {
  const byDomain = _byDomain(list);

  let anchors;
  try { anchors = Array.from(rootEl.querySelectorAll('a[href]')); } catch { return 0; }
  let placed = 0;

  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    if (!rootEl.contains(a) || a.classList.contains('ichip')) continue;
    const text = (a.textContent || '').trim();
    if (!/^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+\/?$/i.test(text)) continue;
    const src = byDomain.get(_domainOf(a.getAttribute('href') || text))
      || byDomain.get(_domainOf(text));
    if (!src || cited.has(src.n)) continue;

    const group = [src];
    while (i + 1 < anchors.length) {
      const nxt = anchors[i + 1];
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

function _placeBySpan(doc, rootEl, spanned, bare) {
  let placed = 0;
  for (const src of spanned) {
    const nodes = _textNodes(doc, rootEl);
    if (!nodes.total) break;
    const want = Math.min(Math.max(0, src.span.end), nodes.total);
    const hit = nodes.list.find((e) => want >= e.start && want <= e.start + e.node.nodeValue.length);
    if (!hit || !rootEl.contains(hit.node)) continue;
    let at = want - hit.start;
    const v = hit.node.nodeValue;
    while (at < v.length && !/\s/.test(v[at]) && !_TRAILING_PUNCT.test(v[at])) at++;
    _wrapClaim(doc, hit.node, at, _chip(doc, [src], bare));
    placed++;
  }
  return placed;
}

function _textNodes(doc, rootEl) {
  const list = [];
  let total = 0;
  let walker;
  try {
    walker = doc.createTreeWalker(rootEl, 4, {
      acceptNode(n) {
        const p = n.parentElement;
        if (!p || p.closest('code, pre, .ichip')) return 2;
        return 1;
      },
    });
  } catch { return { list, total }; }
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    list.push({ node: n, start: total });
    total += n.nodeValue.length;
  }
  return { list, total };
}
