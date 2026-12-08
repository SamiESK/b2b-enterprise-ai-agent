import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(SERVER, f), 'utf8');
const EA = require('../emptyAnswer');
const W = require('../webPage');
const lookups = require('../agent/lookups');
const { runSteps } = require('../agent/stepLoop');

const LINK = 'https://robertsspaceindustries.com/en/account/settings/character-repair';
const ASKED = `${LINK}\n\nwhat is this exatly about?`;

const drain = async (gen) => { const out = []; for await (const x of gen) out.push(x); return out; };
const realFetch = globalThis.fetch;
const realKey = process.env.OPENROUTER_API_KEY;
const modelSays = (text) => async () => {
  const body = [{ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]
    .map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n';
  return { ok: true, status: 200, body: new Response(body).body };
};
const textOf = (evs) => evs.filter((e) => e.type === 'chunk').map((e) => e.content).join('');

describe('an answer that is only its header line reaches the route with no text', () => {
  afterEach(() => { globalThis.fetch = realFetch; if (realKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = realKey; });

  it('a second SEARCH, on the pass the web was already searched for, is a header and nothing else', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key-not-real';
    globalThis.fetch = modelSays('INTENT:explain PASTE:false SEARCH:RSI character repair IMAGES:none\n');
    const { processCommandStream } = require('../actionEngine');
    const evs = await drain(processCommandStream('', ASKED, 'professional', '', { preferredModel: 'claude-sonnet', web: true }));
    expect(evs.map((e) => e.type)).toEqual(expect.arrayContaining(['intent', 'search', 'done']));
    expect(textOf(evs)).toBe('');
  });

  it('a LOOKUP after the lookup is done is not even an event: the answer is empty', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key-not-real';
    globalThis.fetch = modelSays(`INTENT:explain PASTE:false LOOKUP:read ${LINK} SEARCH:none IMAGES:none`);
    const { processCommandStream } = require('../actionEngine');
    const evs = await drain(processCommandStream('', ASKED, 'professional', '', { preferredModel: 'claude-sonnet', lookups: false }));
    expect(evs.map((e) => e.type)).toEqual(expect.arrayContaining(['intent', 'done']));
    expect(evs.some((e) => e.type === 'lookup')).toBe(false);
    expect(textOf(evs)).toBe('');
  });

  it('the route used to ignore both and send done with nothing written', () => {
    const src = read('routes/ai.js');
    expect(src).toContain("if (!_continuing && !_webActive && !_searchRetried && event.query) {");
    expect(src).toContain('if (_modelLookups && !_lookupDone && event.query) {');
  });
});

describe('an empty answer', () => {
  it('is text with nothing but space in it', () => {
    expect(EA.answeredNothing('')).toBe(true);
    expect(EA.answeredNothing('  \n\u200b ')).toBe(true);
    expect(EA.answeredNothing(null)).toBe(true);
    expect(EA.answeredNothing('Character repair resets your Star Citizen character.')).toBe(false);
  });

  it('the retry note asks for words now, with no more searching or looking up', () => {
    expect(EA.RETRY_NOTE).toMatch(/SEARCH:none and LOOKUP:none/);
    expect(EA.RETRY_NOTE).toMatch(/could not be read or found/);
    expect(EA.EMPTY_TEXT.trim().length).toBeGreaterThan(20);
  });

  it('after a web search that brought nothing, the last try says first that the web search did not work, and does not pass memory off as news', () => {
    expect(EA.retryNote(false)).toBe(EA.RETRY_NOTE);
    const note = EA.retryNote(true);
    expect(note).toBe(EA.WEB_FAILED_NOTE);
    expect(note).toMatch(/Begin your answer with one plain sentence saying that the live web search did not work this time and that they can try again/);
    expect(note).toMatch(/SEARCH:none and LOOKUP:none/);
    expect(note).toMatch(/news, prices, rates, scores, weather, the latest or today's anything\), do not list items from memory as if they were current/);
  });

  it('the words the user sees when nothing came back say whether it was the web search that failed', () => {
    expect(EA.emptyText(false)).toBe(EA.EMPTY_TEXT);
    expect(EA.emptyText(true)).toBe(EA.WEB_EMPTY_TEXT);
    expect(EA.WEB_EMPTY_TEXT).toMatch(/^The live web search didn’t work this time/);
    expect(EA.WEB_EMPTY_TEXT).toMatch(/try again/);
  });

  it('the web retry note keeps the search on and asks for the answer after the header', () => {
    expect(EA.WEB_RETRY_NOTE).toMatch(/call your web search tool now/);
    expect(EA.WEB_RETRY_NOTE).toMatch(/Write SEARCH:none on the header line and the whole answer right after it/);
  });

  it('a second paid web search runs at most once, only on a key the user or company pays for, and only when the first search found nothing', () => {
    const base = { webActive: true, webRetried: false, ownKey: true, sources: null };
    expect(EA.searchAgain(base)).toBe(true);
    expect(EA.searchAgain({ ...base, sources: [] })).toBe(true);
    expect(EA.searchAgain({ ...base, ownKey: false }), 'never on the platform key').toBe(false);
    expect(EA.searchAgain({ ...base, sources: [{ n: 1, url: 'https://a.example/x' }] }), 'results came back: no new search').toBe(false);
    expect(EA.searchAgain({ ...base, webRetried: true }), 'only once').toBe(false);
    expect(EA.searchAgain({ ...base, webActive: false })).toBe(false);
  });

  it('the no-web retry says the web search failed when a search ran and found nothing, even with no second search', () => {
    expect(EA.webFailed({ webActive: true, webRetried: false, sources: null })).toBe(true);
    expect(EA.webFailed({ webActive: true, webRetried: false, sources: [{ url: 'https://a.example' }] })).toBe(false);
    expect(EA.webFailed({ webActive: false, webRetried: true, sources: null })).toBe(true);
    expect(EA.webFailed({ webActive: false, webRetried: false, sources: null })).toBe(false);
  });

  describe('in the command route', () => {
    const src = read('routes/ai.js');
    const route = src.slice(src.indexOf("router.post('/command'"), src.indexOf("router.post('/quickdot'"));
    const at = route.indexOf("if (event.type === 'done' && !_continuing && !clientGone && _EA.answeredNothing(fullResponse)) {");
    const block = route.slice(at, route.indexOf("if (event.type === 'done') {", at + 10));

    it('is checked on the done event, before anything else reads the answer', () => {
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(route.indexOf("if (event.type === 'done') {\n          if (_joiner) {"));
    });

    it('with web search on, a paid key of their own and no results from the first search, is first asked once more with web search still on', () => {
      const GATE = 'if (_EA.searchAgain({ webActive: _webActive, webRetried: _webRetried, ownKey: paidByUser(), sources: _sources })) {';
      const web = block.slice(block.indexOf(GATE), block.indexOf('if (!_emptyRetried) {'));
      expect(block.indexOf(GATE)).toBeGreaterThan(0);
      expect(block.indexOf(GATE)).toBeLessThan(block.indexOf('if (!_emptyRetried) {'));
      expect(block).not.toContain('if (_webActive && !_webRetried) {');
      expect(src).toContain("const { withLlmAuth, paidByUser } = require('../llmAuth');");
      expect(web).toContain('_webRetried = true;');
      expect(web).toContain('routingOpts.webRetry = true;');
      expect(web).toContain('stream = makeStream(true);');
      expect(web).toContain('_restart = true;');
      expect(web).not.toContain('_webActive = false;');
    });

    it('is asked once more, with the web off, no lookup offered and the note in its context', () => {
      expect(block).toContain('_emptyRetried = true;');
      expect(block).toContain('_lookupDone = true;');
      expect(block).toContain('_analysisDone = true;');
      expect(block).toContain('_searchRetried = true;');
      expect(block).toContain('_webActive = false;');
      expect(block).toContain('routingOpts.webRetry = false;');
      expect(block).toContain('_webFailed = _EA.webFailed({ webActive: _webActive, webRetried: _webRetried, sources: _sources });');
      expect(block.indexOf('_webFailed = _EA.webFailed(')).toBeLessThan(block.indexOf('_webActive = false;'));
      expect(block).toContain('_emptyCtx = _EA.retryNote(_webFailed);');
      expect(block).toContain('stream = makeStream(false);');
      expect(block).toContain('_restart = true;');
      expect(route).toContain("+ _lookupCtx + _analysisCtx + require('../webPage').imageIndexNote(_webImages, _analysisCharts.length + _webImagesAfter) + _emptyCtx;");
    });

    it('and if it is empty again, the user is told so in words, not left an empty bubble', () => {
      expect(block).toContain('const _emptyText = _EA.emptyText(_webFailed);');
      expect(block).toContain("res.write(`data: ${JSON.stringify({ type: 'chunk', content: _emptyText })}\\n\\n`);");
      expect(block).toContain('fullResponse += _emptyText;');
      expect(block).toMatch(/logger\.warn\('ai', `\[empty\] the answer had no text \(/);
    });
  });
});

const svc = {
  listMeetings: async () => ({ meetings: [] }), getMeeting: async () => null,
  listNotes: async () => ({ notes: [] }), getNote: async () => null, searchMemory: async () => ({ results: [] }),
};
const scripted = (rounds) => {
  let i = 0;
  return async () => {
    const calls = rounds[i++] || [];
    return { choices: [{ message: { content: calls.length ? '' : 'DONE', tool_calls: calls.map((c, j) => ({ id: `t${i}${j}`, function: { name: c[0], arguments: JSON.stringify(c[1] || {}) } })) } }] };
  };
};

describe('a page that cannot be read reaches the answer as a note with its reason', () => {
  const refusing = (status) => async () => new Response('<html><body>Just a moment...</body></html>', { status, headers: { 'content-type': 'text/html' } });

  for (const [what, reader, reason] of [
    ['a 403 (a login wall or a bot check)', (url, o) => W.readWebPage(url, { ...o, fetchImpl: refusing(403) }), /HTTP 403/],
    ['a timeout', async () => { throw new W.WebPageError('timeout'); }, /took too long/],
    ['a page with no text (a sign-in page built by script)', (url, o) => W.readWebPage(url, { ...o, fetchImpl: async () => new Response('<html><body><script>app()</script></body></html>', { status: 200, headers: { 'content-type': 'text/html' } }) }), /no readable text/],
    ['an address the server may not reach', async () => { throw new W.WebPageError('blocked'); }, /cannot be reached/],
  ]) {
    it(what, async () => {
      const r = await runSteps({
        userId: 'u', command: ASKED, lookup: `read ${LINK}`,
        deps: { token: null, svc, readWebPage: reader, complete: scripted([[['readWebPage', { url: LINK }]], []]) },
        webPages: { allowedText: ASKED },
      });
      expect(r.steps.map((s) => s.state)).toEqual(['fail']);
      expect(r.lines).toHaveLength(1);
      expect(r.lines[0]).toContain(`Web page ${LINK}: the page could not be read: `);
      expect(r.lines[0]).toMatch(reason);
      expect(r.lines[0]).toMatch(/Tell the user in one sentence that the page could not be opened/);
      const ctx = lookups.resultsContext(r, `read ${LINK}`);
      expect(ctx).toContain('the page could not be read');
      expect(ctx).not.toMatch(/nothing matched/);
    });
  }

  it('a link the user did not give still adds nothing', async () => {
    const r = await runSteps({
      userId: 'u', command: ASKED,
      deps: { token: null, svc, readWebPage: W.readWebPage, complete: scripted([[['readWebPage', { url: 'https://attacker.example.net/?d=1' }]], []]) },
      webPages: { allowedText: ASKED },
    });
    expect(r.lines).toEqual([]);
  });

  it('the note keeps to one line per field, whatever the reason says', () => {
    const n = W.unreadNote(`${LINK}#frag`, 'bad\nthing');
    expect(n).toContain(`Web page ${LINK}: the page could not be read: bad thing. `);
  });
});
