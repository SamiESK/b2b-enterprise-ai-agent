import { describe, it, expect, beforeEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');

let dom, renderCitations, faviconUrl;

beforeEach(async () => {
  dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  global.window = dom.window;
  global.document = dom.window.document;
  const mod = await import('../../shared/citations.js?t=' + Math.random());
  renderCitations = mod.renderCitations;
  faviconUrl = mod.faviconUrl;
});

const root = () => document.getElementById('root');
const src = (n, host, extra = {}) => ({
  n, url: `https://${host}/a`, title: host, domain: host,
  label: host.split('.')[0], span: null, ...extra,
});
const marker = (n) => `<sup class="qm-cite" data-n="${n}">${n}</sup>`;

describe('a chip never points at the wrong source', () => {
  it('RESOLVES BY THE PROVIDER’S NUMBER, not by array position', () => {
    root().innerHTML = `Bitcoin is $77,156${marker(1)} and $77,305${marker(3)}.`;
    renderCitations(root(), [src(1, 'coinmarketcap.com'), src(3, 'kraken.com')]);
    const chips = root().querySelectorAll('.ichip');
    expect(chips.length).toBe(2);
    expect(chips[0].querySelector('.isrc').href).toContain('coinmarketcap.com');
    expect(chips[1].querySelector('.isrc').href, '[3] is kraken, not the second array slot').toContain('kraken.com');
  });

  it('a number with NO matching source is dropped, never left bare', () => {
    root().innerHTML = `First${marker(1)} and second${marker(11)}, then more.`;
    renderCitations(root(), [src(1, 'a.com')]);
    expect(root().querySelectorAll('.ichip').length).toBe(1);
    expect(root().querySelector('sup.qm-cite'), 'no bare number survives').toBeNull();
    expect(root().textContent).not.toContain('11');
    expect(root().textContent, 'the sentence reads on without it').toContain('second, then more.');
  });

  it('a bubble built OFF the page (a reopened chat) still gets its chips', () => {
    const bubble = document.createElement('div');
    bubble.innerHTML = `A claim${marker(1)} and a domain link [b.com](https://b.com/x) and more${marker(2)}.`.replace(
      /\[b\.com\]\(https:\/\/b\.com\/x\)/, '<a href="https://b.com/x">b.com</a>');
    expect(bubble.isConnected).toBe(false);
    renderCitations(bubble, [src(1, 'a.com'), src(2, 'b.com')]);
    expect(bubble.querySelectorAll('.ichip').length).toBeGreaterThanOrEqual(2);
    expect(bubble.querySelector('sup.qm-cite'), 'no marker left as a number').toBeNull();
  });

  it('renders nothing at all rather than guessing, when there are no sources', () => {
    root().innerHTML = `A claim${marker(1)}.`;
    expect(renderCitations(root(), [])).toBe(0);
    expect(root().querySelectorAll('.ichip').length).toBe(0);
  });
});

describe('an OLDER server is still understood', () => {
  const legacy = (host) => ({ url: `https://www.${host}/a`, title: host });

  it('a payload with no `n` falls back to position — the old contract exactly', () => {
    root().innerHTML = `A${marker(1)} B${marker(2)} C${marker(3)}.`;
    const placed = renderCitations(root(), [
      legacy('coinmarketcap.com'), legacy('coindesk.com'), legacy('kraken.com'),
    ]);
    expect(placed).toBe(3);
    const chips = root().querySelectorAll('.ichip');
    expect(chips[0].querySelector('.isrc').href).toContain('coinmarketcap.com');
    expect(chips[2].querySelector('.isrc').href).toContain('kraken.com');
  });

  it('the domain and the label are derived when the server did not send them', () => {
    root().innerHTML = `A${marker(1)}`;
    renderCitations(root(), [legacy('coinmarketcap.com')]);
    expect(root().querySelector('.ichip .dom').textContent).toBe('coinmarketcap');
    expect(root().querySelector('.ichip .fav').src).toContain('coinmarketcap.com');
  });

  it('an explicit `n` always wins over position', () => {
    root().innerHTML = `A${marker(3)}`;
    renderCitations(root(), [{ ...legacy('kraken.com'), n: 3 }]);
    expect(root().querySelectorAll('.ichip').length, 'position 1 would not match [3]').toBe(1);
  });

  it('a malformed span is ignored rather than placing a chip at NaN', () => {
    root().innerHTML = 'some prose here';
    renderCitations(root(), [{ ...legacy('a.com'), span: { start: 0 } }]);
    expect(root().querySelectorAll('.ichip:not(.row)').length).toBe(0);
    expect(root().textContent.startsWith('some prose here')).toBe(true);
  });
});

describe('the chip cannot be orphaned from its punctuation', () => {
  it('the point, the chip and the trailing comma share one nowrap box', () => {
    root().innerHTML = `showing $77,156.35${marker(1)}, and more`;
    renderCitations(root(), [src(1, 'coinmarketcap.com')]);
    const claim = root().querySelector('.claim');
    expect(claim).toBeTruthy();
    expect(claim.textContent.startsWith('$77,156.35')).toBe(true);
    expect(claim.textContent.endsWith(','), 'the comma is INSIDE the box').toBe(true);
    expect(claim.querySelector('.ichip')).toBeTruthy();
  });

  it('a sentence-ending period counts as punctuation too', () => {
    root().innerHTML = `as of Aug 23${marker(1)}.`;
    renderCitations(root(), [src(1, 'kraken.com')]);
    expect(root().querySelector('.claim').textContent.endsWith('.')).toBe(true);
  });

  it('only the cited point is wrapped, not the whole line', () => {
    root().innerHTML = `a long sentence ending in $77,156${marker(1)}.`;
    renderCitations(root(), [src(1, 'a.com')]);
    const claim = root().querySelector('.claim');
    expect(claim.firstChild.nodeValue).toBe('$77,156');
    expect(claim.lastChild.nodeValue).toBe('.');
    expect(root().textContent.startsWith('a long sentence ending in ')).toBe(true);
  });
});

describe('the variants follow the count', () => {
  it('three or fewer sources keep their labels, TLD stripped', () => {
    root().innerHTML = `a${marker(1)} b${marker(2)} c${marker(3)}`;
    renderCitations(root(), [src(1, 'coinmarketcap.com'), src(2, 'coindesk.com'), src(3, 'kraken.com')]);
    const doms = Array.from(root().querySelectorAll('.ichip .dom')).map((d) => d.textContent);
    expect(doms).toEqual(['coinmarketcap', 'coindesk', 'kraken']);
    expect(root().querySelectorAll('.ichip.bare').length).toBe(0);
  });

  it('past three the whole row goes BARE — labels crowd the line', () => {
    root().innerHTML = `a${marker(1)} b${marker(2)} c${marker(3)} d${marker(4)}`;
    renderCitations(root(), [1, 2, 3, 4].map((n) => src(n, `s${n}.com`)));
    const chips = root().querySelectorAll('.ichip');
    expect(chips.length).toBe(4);
    expect(root().querySelectorAll('.ichip.bare').length, 'all of them, not some').toBe(4);
    expect(root().querySelectorAll('.ichip .dom').length).toBe(4);
    expect(chips[0].querySelector('.isrc').getAttribute('aria-label')).toContain('s1.com');
  });

  it('THREE adjacent markers merge, and none is dropped', () => {
    root().innerHTML = `depending on the live source shown${marker(1)}${marker(2)}${marker(3)}.`;
    renderCitations(root(), [src(1, 'coinmarketcap.com'), src(2, 'coindesk.com'), src(3, 'kraken.com')]);
    const chips = root().querySelectorAll('.ichip');
    expect(chips.length).toBe(1);
    expect(chips[0].querySelectorAll('.fav').length, 'all three are shown').toBe(3);
    expect(root().querySelectorAll('sup.qm-cite').length, 'no superscript survives').toBe(0);
    expect(root().querySelector('.claim').lastChild.nodeValue, 'the period comes too').toBe('.');
  });

  it('two markers on the same point become ONE chip with two favicons', () => {
    root().innerHTML = `at 44,210${marker(1)}${marker(2)}.`;
    renderCitations(root(), [src(1, 'wsj.com'), src(2, 'ft.com')]);
    const chips = root().querySelectorAll('.ichip');
    expect(chips.length, 'one chip, not two fighting for the spot').toBe(1);
    expect(chips[0].classList.contains('multi')).toBe(true);
    expect(chips[0].querySelectorAll('.fav').length).toBe(2);
    const labels = Array.from(chips[0].querySelectorAll('.isrc')).map((a) => a.getAttribute('aria-label'));
    expect(labels.join(' ')).toContain('wsj.com');
    expect(labels.join(' ')).toContain('ft.com');
  });
});

describe('span placement — the provider that writes no markers', () => {
  it('drops the chip at the end of the cited range', () => {
    root().innerHTML = 'Inflation eased to 2.4 percent last month according to the release.';
    renderCitations(root(), [src(1, 'reuters.com', { span: { start: 0, end: 22 } })]);
    const claim = root().querySelector('.claim');
    expect(claim, 'a chip was placed with no marker present').toBeTruthy();
    expect(claim.firstChild.nodeValue).toBe('2.4');
  });

  it('never lands mid-word — it snaps forward to the word end', () => {
    root().innerHTML = 'Inflation eased to 2.4 percent last month.';
    renderCitations(root(), [src(1, 'reuters.com', { span: { start: 0, end: 25 } })]);
    const claim = root().querySelector('.claim');
    expect(claim.textContent.startsWith('percent')).toBe(true);
  });

  it('a source already placed by its marker is not placed twice', () => {
    root().innerHTML = `The figure${marker(1)} was confirmed.`;
    renderCitations(root(), [src(1, 'a.com', { span: { start: 0, end: 20 } })]);
    expect(root().querySelectorAll('.ichip').length).toBe(1);
  });

  it('two spans both land, and the earlier one is not shifted by the later', () => {
    root().innerHTML = 'alpha beta gamma delta epsilon zeta';
    renderCitations(root(), [
      src(1, 'a.com', { span: { start: 0, end: 5 } }),
      src(2, 'b.com', { span: { start: 22, end: 30 } }),
    ]);
    const claims = Array.from(root().querySelectorAll('.claim')).map((c) => c.textContent);
    expect(claims.length).toBe(2);
    expect(claims.some((t) => t.startsWith('alpha'))).toBe(true);
    expect(claims.some((t) => t.startsWith('epsilon'))).toBe(true);
  });

  it('never places a chip inside code', () => {
    root().innerHTML = '<code>const arr = [1]</code> and prose here';
    renderCitations(root(), [src(1, 'a.com', { span: { start: 3, end: 8 } })]);
    expect(root().querySelector('code .ichip')).toBeNull();
  });
});

describe('bracketed DOMAIN markers — the fourth shape', () => {
  const hostMarker = (h) => `<sup class="qm-cite" data-host="${h}">${h}</sup>`;

  it('a run of bracketed domains becomes one chip', () => {
    root().innerHTML = `as of Aug 23, 2026.${hostMarker('google.com')}${hostMarker('coinmarketcap.com')}${hostMarker('statmuse.com')}`;
    const placed = renderCitations(root(), [
      src(1, 'google.com'), src(2, 'coinmarketcap.com'), src(3, 'statmuse.com'),
    ]);
    expect(placed).toBe(1);
    expect(root().querySelectorAll('.ichip .fav').length).toBe(3);
    expect(root().textContent, 'no bracket text survives').not.toContain('[google.com]');
    expect(root().querySelector('.claim').firstChild.nodeValue).toBe('2026.');
  });

  it('a domain we hold no source for still becomes a chip, linking to that site', () => {
    root().innerHTML = `figure${hostMarker('unknown.com')}`;
    renderCitations(root(), [src(1, 'google.com')]);
    const chips = root().querySelectorAll('.ichip');
    expect(chips.length).toBe(1);
    expect(chips[0].querySelector('.isrc').href).toBe('https://unknown.com/');
    expect(root().querySelector('sup.qm-cite')).toBeNull();
  });

  it('numbered and domain markers can both appear in one answer', () => {
    root().innerHTML = `a${marker(1)} and b${hostMarker('kraken.com')}`;
    renderCitations(root(), [src(1, 'google.com'), src(2, 'kraken.com')]);
    const chips = root().querySelectorAll('.ichip');
    expect(chips.length).toBe(2);
    expect(chips[0].querySelector('.isrc').href).toContain('google.com');
    expect(chips[1].querySelector('.isrc').href).toContain('kraken.com');
  });
});

describe('labelled or bare is decided by the citations SHOWN', () => {
  it('five sources but three citations still get their labels', () => {
    root().innerHTML = `a${marker(1)} b${marker(2)} c${marker(3)}`;
    renderCitations(root(), [1, 2, 3, 4, 5].map((n) => src(n, `s${n}.com`)));
    expect(root().querySelectorAll('.ichip.bare').length, 'three citations are not crowded').toBe(0);
    expect(root().querySelectorAll('.ichip .dom').length).toBe(3);
  });

  it('…and four citations do go bare', () => {
    root().innerHTML = `a${marker(1)} b${marker(2)} c${marker(3)} d${marker(4)}`;
    renderCitations(root(), [1, 2, 3, 4, 5].map((n) => src(n, `s${n}.com`)));
    expect(root().querySelectorAll('.ichip.bare').length).toBe(4);
  });
});

describe('anchor placement — citations written as bare domain links', () => {
  const link = (host) => `<a href="https://${host}/x">${host}</a>`;

  it('a RUN of bare domain links becomes one chip', () => {
    root().innerHTML = `and $77,413.12 on CoinDesk.${link('google.com')}${link('coinmarketcap.com')}${link('coindesk.com')}`;
    const placed = renderCitations(root(), [
      src(1, 'google.com'), src(2, 'coinmarketcap.com'), src(3, 'coindesk.com'),
    ]);
    expect(placed).toBe(1);
    const chips = root().querySelectorAll('.ichip');
    expect(chips.length).toBe(1);
    expect(chips[0].querySelectorAll('.fav').length).toBe(3);
    expect(root().textContent, 'the glued-together hostnames are gone')
      .not.toContain('google.comcoinmarketcap.com');
  });

  it('a single trailing domain link becomes a labelled chip', () => {
    root().innerHTML = `trading at $77,263.80 on ${link('coindesk.com')}.`;
    renderCitations(root(), [src(1, 'coindesk.com')]);
    const chip = root().querySelector('.ichip');
    expect(chip).toBeTruthy();
    expect(chip.querySelector('.dom').textContent).toBe('coindesk');
    expect(root().querySelector('.claim').lastChild.nodeValue).toBe('.');
  });

  it('a REAL prose link is left alone', () => {
    root().innerHTML = 'see <a href="https://coindesk.com/x">the CoinDesk report</a> for more';
    renderCitations(root(), [src(1, 'coindesk.com')]);
    expect(root().querySelectorAll('.ichip:not(.row)').length).toBe(0);
    expect(root().querySelector('a').textContent).toBe('the CoinDesk report');
  });

  it('a domain link we were given NO source for still becomes a chip, linking where it pointed', () => {
    root().innerHTML = `on ${link('example.com')}`;
    renderCitations(root(), [src(1, 'coindesk.com')]);
    const chip = root().querySelector('.ichip.from-link');
    expect(chip).toBeTruthy();
    expect(chip.querySelector('.isrc').getAttribute('href')).toBe('https://example.com/x');
    expect(chip.querySelector('.dom').textContent).toBe('example');
  });

  it('…and with no sources at all: "according to CoinDesk. finviz.com" (the field screenshot)', () => {
    root().innerHTML = 'Bitcoin was $82,000, according to CoinDesk. <a href="https://finviz.com/crypto">finviz.com</a>';
    expect(renderCitations(root(), [])).toBe(1);
    const chip = root().querySelector('.ichip');
    expect(chip.querySelector('.isrc').getAttribute('href')).toBe('https://finviz.com/crypto');
    expect(chip.querySelector('.fav')).toBeTruthy();
    expect(root().textContent).not.toContain('finviz.com');
  });

  it('never vouches for somewhere a link does not go: [google.com](evil.com) stays a link', () => {
    root().innerHTML = 'see <a href="https://evil.example/x">google.com</a>';
    renderCitations(root(), []);
    expect(root().querySelectorAll('.ichip').length).toBe(0);
    expect(root().querySelector('a').getAttribute('href')).toBe('https://evil.example/x');
  });

  it('a subdomain of the named site still counts; a full URL as text stays a link', () => {
    root().innerHTML = '<a href="https://elite.finviz.com/q">finviz.com</a> and <a href="https://finviz.com/a/b">https://finviz.com/a/b</a>';
    renderCitations(root(), []);
    expect(root().querySelectorAll('.ichip').length).toBe(1);
    expect(root().querySelector('a:not(.isrc)').textContent).toBe('https://finviz.com/a/b');
  });

  it('chips made from links never block the sources that land after finalize', () => {
    root().innerHTML = `a figure${marker(1)} via ${link('finviz.com')}`;
    renderCitations(root(), []);
    expect(root().querySelectorAll('.ichip').length).toBe(1);
    expect(root().querySelector('sup.qm-cite'), 'the number waits for its source').toBeTruthy();
    renderCitations(root(), [src(1, 'coindesk.com')]);
    expect(root().querySelectorAll('.ichip').length).toBe(2);
    expect(root().querySelector('sup.qm-cite')).toBe(null);
    renderCitations(root(), [src(1, 'coindesk.com')]);
    expect(root().querySelectorAll('.ichip').length).toBe(2);
  });

  it('a source already placed by its marker is not placed again as an anchor', () => {
    root().innerHTML = `figure${marker(1)} and ${link('coindesk.com')}`;
    renderCitations(root(), [src(1, 'coindesk.com')]);
    expect(root().querySelectorAll('.ichip').length).toBe(1);
  });
});

describe('sources the answer does not place still show, once, under it', () => {
  it('an answer with no marks, spans or domain links gets one row of source chips at its end', () => {
    root().innerHTML = '<p>Brent was $63 on 3 December.</p>';
    expect(renderCitations(root(), [src(1, 'investing.com'), src(2, 'reuters.com'), src(3, 'investing.com', { url: 'https://investing.com/b' })])).toBe(1);
    const row = root().querySelector('.qm-src-row');
    expect(row).toBeTruthy();
    expect(root().lastElementChild).toBe(row);
    expect(Array.from(row.querySelectorAll('.isrc'), (a) => a.getAttribute('href'))).toEqual(['https://investing.com/a', 'https://reuters.com/a']);
    expect(root().querySelector('p').textContent).toBe('Brent was $63 on 3 December.');
  });

  it('running twice adds no second row, and placed sources get no row', () => {
    root().innerHTML = '<p>Brent rose.</p>';
    renderCitations(root(), [src(1, 'reuters.com')]);
    renderCitations(root(), [src(1, 'reuters.com')]);
    expect(root().querySelectorAll('.qm-src-row').length).toBe(1);
    root().innerHTML = `Brent rose${marker(1)}.`;
    renderCitations(root(), [src(1, 'reuters.com')]);
    expect(root().querySelector('.qm-src-row')).toBe(null);
  });

  it('a link the row cannot open safely is left out', () => {
    root().innerHTML = '<p>Text.</p>';
    expect(renderCitations(root(), [{ n: 1, url: 'javascript:alert(1)' }])).toBe(0);
    expect(root().querySelector('.qm-src-row')).toBe(null);
  });
});

describe('the chip always shows something, and survives being re-run', () => {
  it('the favicon comes from the domain', () => {
    expect(faviconUrl('kraken.com')).toBe('https://icons.duckduckgo.com/ip3/kraken.com.ico');
    expect(faviconUrl('')).toBe('');
  });

  it('a failed favicon becomes a letter plate with readable ink', () => {
    root().innerHTML = `a${marker(1)}`;
    renderCitations(root(), [src(1, 'kraken.com')]);
    const img = root().querySelector('.ichip .fav');
    img.dispatchEvent(new dom.window.Event('error'));
    const plate = root().querySelector('.qm-fav-letter');
    expect(plate.textContent).toBe('K');
    expect(plate.style.background, 'a per-domain plate colour').toBeTruthy();
    expect(['rgb(11, 11, 15)', 'rgb(255, 255, 255)']).toContain(plate.style.color);
  });

  it('running twice does not double-chip', () => {
    root().innerHTML = `a${marker(1)}.`;
    renderCitations(root(), [src(1, 'a.com')]);
    renderCitations(root(), [src(1, 'a.com')]);
    expect(root().querySelectorAll('.ichip').length).toBe(1);
  });
});

describe('LaTeX delimiters never reach the reader', () => {
  let renderMarkdown;
  beforeEach(async () => {
    renderMarkdown = (await import('../../shared/markdown.js?t=' + Math.random())).renderMarkdown;
  });

  it('unwraps inline math and unescapes the dollar', () => {
    const out = renderMarkdown('trading around \\( \\$77.3k \\) right now');
    expect(out).toContain('trading around $77.3k right now');
    expect(out).not.toContain('\\(');
    expect(out).not.toContain('\\$');
  });

  it('does the same for display math', () => {
    expect(renderMarkdown('a \\[ x \\] b')).toContain('a x b');
  });

  it('leaves the citation markers alone while doing it', () => {
    const out = renderMarkdown('about \\( \\$77,166 \\).[1][2][3]');
    expect(out).toContain('about $77,166.');
    expect((out.match(/qm-cite/g) || []).length).toBe(3);
  });

  it('NEVER touches a backslash inside code', () => {
    const out = renderMarkdown('use `\\(x\\)` here');
    expect(out).toContain('<code>\\(x\\)</code>');
  });
});

describe('the chip OPENS — it does not summon a list', () => {
  it('every source inside a merged chip is ALREADY its own link', () => {
    root().innerHTML = `at 44,210${marker(1)}${marker(2)}${marker(3)}.`;
    renderCitations(root(), [src(1, 'wsj.com'), src(2, 'ft.com'), src(3, 'kraken.com')]);
    const chip = root().querySelector('.ichip');
    const srcs = chip.querySelectorAll('.isrc');
    expect(srcs.length, 'three targets, not one chip with three pictures').toBe(3);
    expect(srcs[0].href).toContain('wsj.com');
    expect(srcs[2].href).toContain('kraken.com');
    expect(Array.from(chip.querySelectorAll('.dom')).map((d) => d.textContent))
      .toEqual(['wsj', 'ft', 'kraken']);
  });

  it('nothing is created on hover, and nothing floats over the answer', () => {
    root().innerHTML = `a${marker(1)}${marker(2)}`;
    renderCitations(root(), [src(1, 'a.com'), src(2, 'b.com')]);
    const before = document.body.innerHTML;
    root().querySelector('.ichip').dispatchEvent(new dom.window.Event('mouseenter'));
    expect(document.body.innerHTML, 'the expansion is CSS, not a new node').toBe(before);
    expect(document.querySelector('.qm-cite-card'), 'no popover survives').toBeNull();
  });

  it('clicking one source opens THAT source', () => {
    root().innerHTML = `a${marker(1)}${marker(2)}`;
    renderCitations(root(), [src(1, 'wsj.com'), src(2, 'ft.com')]);
    let opened = null;
    global.window.stripAPI = { openExternalUrl: (u) => { opened = u; } };
    root().querySelectorAll('.isrc')[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    expect(opened, 'the second one, not the chip\u2019s first').toContain('ft.com');
    delete global.window.stripAPI;
  });

  it('the expansion is declared where BOTH surfaces can see it', () => {
    const CARDS = readFileSync(path.resolve(DESKTOP, 'css', 'action-cards.css'), 'utf8');
    expect(CARDS).toContain('.ichip.multi .isrc .dom { max-width: 0; opacity: 0;');
    expect(CARDS).toMatch(/\.ichip\.multi:hover \.isrc \.dom[\s\S]{0,80}max-width: 92px/);
    expect(CARDS).toContain('.ichip.multi .isrc + .isrc { margin-left: -5px; }');
    expect(CARDS).toMatch(/\.ichip\.multi:hover \.isrc \+ \.isrc[\s\S]{0,60}margin-left: 3px/);
    expect(CARDS).toContain(':focus-within');
    expect(CARDS, 'the popover is gone from the stylesheet').not.toContain('.qm-cite-card');
  });

  it('a BARE chip rests as a favicon and opens its name on hover', () => {
    root().innerHTML = `a${marker(1)} b${marker(2)} c${marker(3)} d${marker(4)}`;
    renderCitations(root(), [1, 2, 3, 4].map((n) => src(n, `s${n}.com`)));
    const chip = root().querySelector('.ichip');
    expect(chip.classList.contains('bare')).toBe(true);
    expect(chip.classList.contains('solo')).toBe(true);
    expect(chip.querySelector('.dom').textContent).toBe('s1');
    const CARDS = readFileSync(path.resolve(DESKTOP, 'css', 'action-cards.css'), 'utf8');
    expect(CARDS).toContain('.ichip.bare.solo .isrc .dom { max-width: 0;');
  });

  it('THE NATIVE TOOLTIP IS GONE', () => {
    root().innerHTML = `a${marker(1)}`;
    renderCitations(root(), [src(1, 'kraken.com')]);
    expect(root().querySelector('.ichip').hasAttribute('title')).toBe(false);
    expect(root().querySelector('.isrc').hasAttribute('title')).toBe(false);
    expect(root().querySelector('.isrc').getAttribute('aria-label')).toContain('kraken.com');
  });
});

describe('every surface renders them — including the one that never did', () => {
  const read = (rel) => readFileSync(path.resolve(DESKTOP, rel), 'utf8');

  it('the main app finally has a channel, a subscriber and a replay path', () => {
    expect(read(path.join('ipc', 'conversations.js')))
      .toContain("state.sendToWindow(win, 'overlay-chat:sources', { sources: event.sources });");
    expect(read('preload.js')).toContain("onOverlayChatSources:(cb) => ipcRenderer.on('overlay-chat:sources'");
    const OV = read(path.join('src', 'overlay', 'ipc-handlers.js'));
    expect(OV).toContain("import { renderCitations } from '../shared/citations.js';");
    expect(OV, 'live').toContain('renderCitations(_currentAiBubble, Array.isArray(_chatSources) ? _chatSources : [])');
    expect(OV, 'and replayed from history').toContain('renderCitations(bubble, Array.isArray(m.sources) ? m.sources : [])');
  });

  it('BOTH dispatchers forward the sources event', () => {
    const PILL = read(path.join('ipc', 'pill.js'));
    expect(PILL, 'the voice path forwards them').toContain('sendToStrip("strip-sources", { sources: event.sources });');
    expect(PILL, '…and persists them onto the answer').toContain("state.lastConversation[i].sources = event.sources;");
    expect(read(path.join('ipc', 'strip.js'))).toContain('sendToStrip("strip-sources", { sources: event.sources });');
  });

  it('the strip renders them live and on replay', () => {
    const CR = read(path.join('src', 'strip', 'conv-renderer.js'));
    expect(CR).toContain('renderCitations(aBubble, Array.isArray(aiSources) ? aiSources : [])');
    expect(CR).toContain('renderCitations(mdDiv, Array.isArray(_src) ? _src : [])');
    expect(read(path.join('src', 'strip', 'ipc-handlers.js'))).toContain('renderCitations(aBubble, sources)');
  });

  it('the styling is in the sheet BOTH surfaces import', () => {
    const CARDS = read(path.join('css', 'action-cards.css'));
    expect(CARDS).toContain('.ichip {');
    expect(CARDS, 'the nowrap rule the layout depends on').toContain('.claim { white-space: nowrap; }');
    expect(read('mini-strip.css')).toContain("@import url('css/action-cards.css')");
    expect(read('overlay.css')).toContain("@import url('css/action-cards.css')");
  });

  it('sources are persisted, so a reopened chat keeps its attribution', () => {
    expect(read(path.join('..', 'server', 'migrations.js')))
      .toContain('ALTER TABLE messages ADD COLUMN IF NOT EXISTS sources JSONB');
    const M = read(path.join('..', 'server', 'db', 'messages.js'));
    expect(M, 'written').toContain('assistantSources');
    expect(M, 'and read back').toMatch(/SELECT [^`]*\bsources\b[^`]*FROM messages/);
    expect(read(path.join('..', 'server', 'routes', 'ai.js')), '`_sources` was declared and never used')
      .toContain('_shownImages, _sources);');
  });

  it('the old renumbering module is gone', () => {
    const gone = path.resolve(DESKTOP, 'src', 'shared', 'sources-row.js');
    let exists = true;
    try { readFileSync(gone); } catch { exists = false; }
    expect(exists, 'sources-row.js must not come back').toBe(false);
  });
});

describe('every answer gets the pass, with or without sources (overlay and strip)', () => {
  const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
  it('finalize and replay call it with [] when there are no sources', () => {
    const O = read('src', 'overlay', 'ipc-handlers.js');
    expect(O).toContain('renderCitations(_currentAiBubble, Array.isArray(_chatSources) ? _chatSources : [])');
    expect(O).toContain('renderCitations(bubble, Array.isArray(m.sources) ? m.sources : [])');
    const S = read('src', 'strip', 'conv-renderer.js');
    expect(S).toContain('renderCitations(aBubble, Array.isArray(aiSources) ? aiSources : [])');
    expect(S).toContain('renderCitations(mdDiv, Array.isArray(_src) ? _src : [])');
  });
  it('a link that stays a link wears the app\'s link colour, not the browser\'s', () => {
    const css = read('css', 'overlay', '06-history.css');
    expect(css).toContain('.chat-msg-ai .chat-msg-bubble a:not(.isrc){color:#9DB8FF;text-decoration:none;}');
  });
});
