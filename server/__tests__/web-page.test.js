import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const dns = require_('dns');
const S = require_('../safeFetch');
const W = require_('../webPage');

const page = (body, { status = 200, type = 'text/html; charset=utf-8', headers = {} } = {}) =>
  new Response(body, { status, headers: { 'content-type': type, ...headers } });

const resp = (status, location) => ({
  status,
  headers: { get: (k) => (k.toLowerCase() === 'location' ? location : null) },
  body: { cancel: async () => {} },
});

const LINK = 'https://news.example.com/story?id=7';
const ASKED = `Can you summarise ${LINK}, please?`;

describe('only links the user supplied are opened', () => {
  it('finds links in text, without trailing punctuation or the fragment', () => {
    expect(W.linksIn('see https://a.example.com/x. and (https://b.example.com/y), then https://en.example.org/wiki/Foo_(bar)!'))
      .toEqual(['https://a.example.com/x', 'https://b.example.com/y', 'https://en.example.org/wiki/Foo_(bar)']);
    expect(W.linksIn('https://a.example.com/x#part')).toEqual(['https://a.example.com/x']);
  });

  it('matches the same link written slightly differently, never a changed one', () => {
    expect(W.isUserLink('https://NEWS.example.com/story?id=7', ASKED)).toBe(true);
    expect(W.isUserLink('https://news.example.com/story?id=7#top', ASKED)).toBe(true);
    expect(W.isUserLink('https://news.example.com/story?id=7&leak=secret', ASKED)).toBe(false);
    expect(W.isUserLink('https://attacker.example.net/?d=notes', ASKED)).toBe(false);
    expect(W.isUserLink('https://news.example.com/', ASKED)).toBe(false);
    expect(W.isUserLink('javascript:alert(1)', 'javascript:alert(1)')).toBe(false);
  });

  it('what the user supplied is the message, the screen, the attachment and their own earlier messages', () => {
    const t = W.userText({
      command: 'read it',
      screenText: 'on screen https://screen.example.com/a',
      fileText: 'in the file https://file.example.com/b',
      history: [{ role: 'user', content: 'earlier https://said.example.com/c' }, { role: 'assistant', content: 'model said https://model.example.com/d' }],
    });
    expect(W.linksIn(t)).toEqual(['https://screen.example.com/a', 'https://file.example.com/b', 'https://said.example.com/c']);
  });

  it('refuses a model-made link before any request is sent', async () => {
    let called = 0;
    const err = await W.readWebPage('https://attacker.example.net/?d=secret', { allowedText: ASKED, fetchImpl: async () => { called++; return page('x'); } }).catch((e) => e);
    expect(err).toBeInstanceOf(W.WebPageError);
    expect(err.code).toBe('not_from_user');
    expect(called).toBe(0);
  });
});

describe('readWebPage turns a page into capped, readable text', () => {
  it('HTML: title, text, no scripts, styles or navigation, entities decoded', async () => {
    const html = '<html><head><title>Q3 &amp; results</title><style>.x{}</style></head><body><nav>Home | About</nav>'
      + '<script>steal()</script><h1>Revenue up</h1><p>Sales rose 12&#37; to &euro;4&nbsp;m &mdash; a record.</p><footer>Cookies</footer></body></html>';
    let seen;
    const r = await W.readWebPage(LINK, { allowedText: ASKED, fetchImpl: async (u, o) => { seen = [u, o]; return page(html); } });
    expect(seen[0]).toBe(LINK);
    expect(seen[1].signal).toBeTruthy();
    expect(r.title).toBe('Q3 & results');
    expect(r.text).toMatch(/Revenue up/);
    expect(r.text).toMatch(/Sales rose 12% to €4 m — a record\./);
    expect(r.text).not.toMatch(/steal|Home \| About|Cookies|\.x\{\}/);
    expect(r.cut).toBe(false);
  });

  it('plain text is kept as it is', async () => {
    const r = await W.readWebPage(LINK, { allowedText: ASKED, fetchImpl: async () => page('line one\r\nline two', { type: 'text/plain' }) });
    expect(r.text).toBe('line one\nline two');
  });

  it('decodes the charset the page declares', async () => {
    const body = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
    const r = await W.readWebPage(LINK, { allowedText: ASKED, fetchImpl: async () => page(body, { type: 'text/plain; charset=iso-8859-1' }) });
    expect(r.text).toBe('café');
  });

  it('cuts long text with a note', async () => {
    const r = await W.readWebPage(LINK, { allowedText: ASKED, maxChars: 50, fetchImpl: async () => page('a'.repeat(120), { type: 'text/plain' }) });
    expect(r.cut).toBe(true);
    expect(r.chars).toBe(120);
    expect(r.text).toMatch(/^a{50}\n… \(cut: the first 50 of 120 characters of the page\)$/);
  });

  it.each([
    ['a PDF', () => page('%PDF', { type: 'application/pdf' }), 'not_text'],
    ['an image', () => page('x', { type: 'image/png' }), 'not_text'],
    ['an error page', () => page('nope', { status: 404 }), 'failed'],
    ['a page with no text', () => page('<html><body><script>x()</script></body></html>'), 'empty'],
    ['a page that says it is too large', () => page('x', { headers: { 'content-length': String(W.MAX_BYTES + 1) } }), 'too_large'],
  ])('refuses %s', async (_n, make, code) => {
    const err = await W.readWebPage(LINK, { allowedText: ASKED, fetchImpl: async () => make() }).catch((e) => e);
    expect(err.code).toBe(code);
  });

  it('stops reading a body that grows past the size cap', async () => {
    const big = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024)); } });
    const err = await W.readWebPage(LINK, { allowedText: ASKED, maxBytes: 4096, fetchImpl: async () => new Response(big, { headers: { 'content-type': 'text/html' } }) }).catch((e) => e);
    expect(err.code).toBe('too_large');
  });

  it('gives up on a slow page', async () => {
    const slow = (_u, o) => new Promise((_r, rej) => o.signal.addEventListener('abort', () => rej(o.signal.reason)));
    const err = await W.readWebPage(LINK, { allowedText: ASKED, timeoutMs: 20, fetchImpl: slow }).catch((e) => e);
    expect(err.code).toBe('timeout');
  });

  it('a blocked address, at connect time or on a redirect, is reported as blocked', async () => {
    const atConnect = async () => { throw new TypeError('fetch failed', { cause: new S.BlockedUrlError('x resolves to an address QuickMind may not reach') }); };
    expect((await W.readWebPage(LINK, { allowedText: ASKED, fetchImpl: atConnect }).catch((e) => e)).code).toBe('blocked');
    const redirect = S.webPages.makeSafeFetch(async () => resp(302, 'https://169.254.169.254/latest/meta-data'));
    expect((await W.readWebPage(LINK, { allowedText: ASKED, fetchImpl: redirect }).catch((e) => e)).code).toBe('blocked');
  });

  it('the default fetch is the web-page guard', () => {
    expect(W.readWebPage.toString()).toMatch(/fetchImpl = webPages\.safeFetch/);
    expect(W.MAX_PAGES_PER_TURN).toBe(3);
  });
});

describe('the web-page guard: public pages only unless listed in QM_WEB_PAGE_HOSTS', () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; });

  it.each([
    'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f000001/', 'https://0177.0.0.1/', 'https://0x7f.1/', 'https://127.1/',
    'https://017700000001/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://[::ffff:7f00:1]/', 'https://[fd00::1]/',
    'https://[fe80::1]/', 'https://[64:ff9b::a9fe:a9fe]/', 'https://169.254.169.254/', 'https://100.64.0.1/', 'https://10.0.0.1/',
    'https://192.168.1.1/', 'https://localhost/', 'https://intranet.local/', 'https://metadata.google.internal/',
    'http://news.example.com/', 'https://user:pw@news.example.com/', 'file:///etc/passwd', 'ftp://news.example.com/',
  ])('refuses %s', (u) => {
    expect(() => S.webPages.checkUrl(u)).toThrow(S.BlockedUrlError);
  });

  it('accepts a public https page', () => {
    expect(S.webPages.checkUrl('https://news.example.com/a').hostname).toBe('news.example.com');
  });

  it('a listed internal host may be read, over http too; the data-source list does not open it', () => {
    process.env.QM_PRIVATE_HOSTS = 'wiki.corp.local,10.30.0.0/16';
    expect(() => S.webPages.checkUrl('http://wiki.corp.local/page')).toThrow();
    expect(() => S.webPages.checkUrl('https://10.30.1.2/')).toThrow();
    process.env.QM_PRIVATE_HOSTS = '';
    process.env.QM_WEB_PAGE_HOSTS = 'wiki.corp.local,10.30.0.0/16';
    expect(S.webPages.checkUrl('http://wiki.corp.local/page').protocol).toBe('http:');
    expect(S.webPages.checkUrl('https://10.30.1.2/').hostname).toBe('10.30.1.2');
    expect(() => S.webPages.checkUrl('https://10.31.0.1/')).toThrow();
    expect(() => S.webPages.checkUrl('http://127.0.0.1/')).toThrow();
    expect(() => S.checkUrl('http://wiki.corp.local/mcp')).toThrow();
    expect(S.WEB_PAGE_HOSTS_ENV).toBe('QM_WEB_PAGE_HOSTS');
  });

  describe('names are checked against every address they resolve to', () => {
    const orig = dns.lookup;
    afterEach(() => { dns.lookup = orig; });
    const answers = { 'rebind.example.com': ['93.184.216.34', '10.0.0.5'], 'six.example.com': ['::1'], 'ok.example.com': ['93.184.216.34'], 'wiki.corp.local': ['10.30.1.2'] };
    const stub = () => { dns.lookup = (h, _o, cb) => cb(null, (answers[h] || []).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))); };
    const look = (host) => new Promise((resolve) => S.webPages.guardedLookup(host, { all: true }, (err, list) => resolve(err || list)));

    it('refuses a name with any internal answer, IPv6 included, and no answer at all', async () => {
      stub();
      expect(await look('rebind.example.com')).toBeInstanceOf(S.BlockedUrlError);
      expect(await look('six.example.com')).toBeInstanceOf(S.BlockedUrlError);
      expect(await look('nothing.example.com')).toBeInstanceOf(S.BlockedUrlError);
      expect(await look('ok.example.com')).toEqual([{ address: '93.184.216.34', family: 4 }]);
    });

    it('lets a listed internal name resolve to its internal address', async () => {
      stub();
      expect(await look('wiki.corp.local')).toBeInstanceOf(S.BlockedUrlError);
      process.env.QM_WEB_PAGE_HOSTS = 'wiki.corp.local';
      expect(await look('wiki.corp.local')).toEqual([{ address: '10.30.1.2', family: 4 }]);
    });
  });

  describe('redirects', () => {
    it('re-checks every hop, resolving a relative Location against the page', async () => {
      const seen = [];
      const f = S.webPages.makeSafeFetch(async (u) => { seen.push(u); return seen.length === 1 ? resp(301, '/moved') : page('ok', { type: 'text/plain' }); });
      const r = await f('https://news.example.com/a/b');
      expect(seen).toEqual(['https://news.example.com/a/b', 'https://news.example.com/moved']);
      expect(r.url).toBe('https://news.example.com/moved');
    });

    it.each(['http://news.example.com/', 'https://[::1]/', 'https://2130706433/', 'https://intranet.local/'])('refuses a redirect to %s', async (to) => {
      const f = S.webPages.makeSafeFetch(async () => resp(302, to));
      await expect(f('https://news.example.com/')).rejects.toThrow(S.BlockedUrlError);
    });

    it('stops after three redirects', async () => {
      let n = 0;
      const f = S.webPages.makeSafeFetch(async () => { n++; return resp(307, 'https://news.example.com/again'); });
      await expect(f('https://news.example.com/')).rejects.toThrow(/too many redirects/);
      expect(n).toBe(S.WEB_PAGE_MAX_REDIRECTS + 1);
      expect(S.WEB_PAGE_MAX_REDIRECTS).toBe(3);
      expect(S.MAX_REDIRECTS).toBe(5);
    });
  });
});
