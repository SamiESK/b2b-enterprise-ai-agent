import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import http from 'node:http';

// Memory search on a company's own server (ADR 0046): TEI beside the API turns
// text into vectors, and the database's vector columns take the model's size.
// These run the real client against a stand-in TEI (fetch, then a real HTTP
// server), and the column check against a stand-in database.
const require = createRequire(import.meta.url);
const E = require('../embeddings');

const TEI = { EMBEDDINGS_PROVIDER: 'tei' };
const settings = (env = {}) => E.embeddingSettings({ ...TEI, ...env });

// A fetch that answers like TEI's /embed: a vector of `dims` numbers per input,
// and records each request body.
function fakeTei({ dims = 1024, answers = [] } = {}) {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push({ url, body });
    const scripted = answers.shift();
    if (scripted) return scripted(body);
    return new Response(JSON.stringify(body.inputs.map((t, i) => Array(dims).fill(0).map((_, j) => (j === 0 ? t.length : i)))), { status: 200 });
  };
  return { fetchImpl, bodies };
}

describe('embedding settings', () => {
  it('Voyage with 1536 numbers unless the server says otherwise', () => {
    expect(E.embeddingSettings({})).toMatchObject({ provider: 'voyage', local: false, dims: 1536 });
  });

  it('TEI: the service beside the API, Qwen3-Embedding-0.6B and its 1024 numbers, a query prompt and none for stored text', () => {
    expect(settings()).toMatchObject({
      provider: 'tei', local: true, dims: 1024, url: 'http://tei:80', model: 'Qwen/Qwen3-Embedding-0.6B',
      queryPrompt: 'query', documentPrompt: '', batch: 32, maxChars: 2000,
    });
    expect(settings({ EMBEDDINGS_URL: 'http://127.0.0.1:8080/', EMBEDDINGS_DIMS: '768', EMBEDDINGS_QUERY_PROMPT: '' }))
      .toMatchObject({ url: 'http://127.0.0.1:8080', dims: 768, queryPrompt: '' });
  });

  it('an unknown provider stops the boot with a sentence instead of sending text somewhere unchosen', () => {
    expect(() => E.embeddingSettings({ EMBEDDINGS_PROVIDER: 'tie' })).toThrow(/voyage or tei/);
  });

  it('a size pgvector cannot index stops the boot too', () => {
    for (const bad of ['0', '2001', 'big', '10.5']) {
      expect(() => settings({ EMBEDDINGS_DIMS: bad })).toThrow(/whole number from 1 to 2000/);
    }
  });
});

describe('TEI client', () => {
  it('sends texts in batches TEI accepts and keeps their order', async () => {
    const { fetchImpl, bodies } = fakeTei();
    const texts = Array.from({ length: 70 }, (_, i) => `text ${i}`);
    const out = await E.teiEmbed(texts, { settings: settings(), fetchImpl });
    expect(bodies.map((b) => b.body.inputs.length)).toEqual([32, 32, 6]);
    expect(bodies[0].url).toBe('http://tei:80/embed');
    expect(out).toHaveLength(70);
    expect(out[69][0]).toBe('text 69'.length);
    expect(out[40][1]).toBe(8);   // second batch, ninth input: its own vector, in place
  });

  it('a search carries the model\'s query prompt; stored text carries none unless one is set', async () => {
    const { fetchImpl, bodies } = fakeTei();
    await E.teiEmbed(['who is the Acme contact?'], { kind: 'query', settings: settings(), fetchImpl });
    await E.teiEmbed(['Dana runs the Acme account.'], { settings: settings(), fetchImpl });
    await E.teiEmbed(['Dana runs the Acme account.'], { settings: settings({ EMBEDDINGS_DOCUMENT_PROMPT: 'document' }), fetchImpl });
    expect(bodies.map((b) => b.body.prompt_name)).toEqual(['query', undefined, 'document']);
    expect(bodies.every((b) => b.body.normalize === true && b.body.truncate === true)).toBe(true);
  });

  it('a long text is searched by its start, and an empty one is sent as a space', async () => {
    const { fetchImpl, bodies } = fakeTei();
    await E.teiEmbed(['x'.repeat(9000), ''], { settings: settings(), fetchImpl });
    expect(bodies[0].body.inputs.map((t) => t.length)).toEqual([2000, 1]);
  });

  it('a model of another size than the database is refused with both sizes named', async () => {
    const { fetchImpl } = fakeTei({ dims: 768 });
    await expect(E.teiEmbed(['a'], { settings: settings(), fetchImpl }))
      .rejects.toThrow(/gives 768 numbers a text, and this server's database holds 1024/);
  });

  it('a full queue (429) or a restart (503) is tried again; a batch TEI will not take says what to change', async () => {
    const busy = () => new Response(JSON.stringify({ error: 'Model is overloaded', error_type: 'overloaded' }), { status: 429 });
    const { fetchImpl, bodies } = fakeTei({ answers: [busy] });
    const out = await E.teiEmbed(['a'], { settings: settings(), fetchImpl, baseDelayMs: 1 });
    expect([bodies.length, out.length]).toEqual([2, 1]);

    const tooMany = () => new Response(JSON.stringify({ error: 'batch size 64 > maximum allowed batch size 32', error_type: 'validation' }), { status: 413 });
    const f2 = fakeTei({ answers: [tooMany] });
    await expect(E.teiEmbed(['a'], { settings: settings(), fetchImpl: f2.fetchImpl, baseDelayMs: 1 }))
      .rejects.toThrow(/HTTP 413.*EMBEDDINGS_BATCH must not exceed TEI's MAX_CLIENT_BATCH_SIZE/);
    expect(f2.bodies).toHaveLength(1);
  });

  it('TEI not up yet (a new server still fetching its model) is tried again, then named', async () => {
    let calls = 0;
    const down = async () => { calls += 1; throw new TypeError('fetch failed'); };
    await expect(E.teiEmbed(['a'], { kind: 'query', settings: settings(), fetchImpl: down, baseDelayMs: 1 }))
      .rejects.toThrow(/TEI at http:\/\/tei:80 did not answer: fetch failed/);
    expect(calls).toBe(2);   // a search: a command is waiting, and memory has a keyword fallback
    calls = 0;
    await expect(E.teiEmbed(['a'], { settings: settings(), fetchImpl: down, baseDelayMs: 1 })).rejects.toThrow();
    expect(calls).toBe(4);   // stored text: nobody is waiting
  });

  describe('over real HTTP', () => {
    let server, url, seen;
    beforeAll(async () => {
      server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          seen = { method: req.method, path: req.url, type: req.headers['content-type'], body: JSON.parse(raw) };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(seen.body.inputs.map(() => [0.6, 0.8])));
        });
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      url = `http://127.0.0.1:${server.address().port}`;
    });
    afterAll(() => new Promise((r) => server.close(r)));

    it('POSTs JSON to /embed and reads the vectors back', async () => {
      const out = await E.teiEmbed(['hello'], { kind: 'query', settings: settings({ EMBEDDINGS_URL: url, EMBEDDINGS_DIMS: '2' }) });
      expect(out).toEqual([[0.6, 0.8]]);
      expect(seen).toMatchObject({ method: 'POST', path: '/embed', type: 'application/json', body: { inputs: ['hello'], prompt_name: 'query' } });
    });
  });
});

describe('the memory vectors follow the model while they are empty', () => {
  // A stand-in for the migration's session: column sizes and stored counts.
  function db(cols) {
    const sql = [];
    const query = async (text, params) => {
      sql.push(text.replace(/\s+/g, ' ').trim());
      if (/FROM pg_attribute/.test(text)) {
        const c = cols[params[0]];
        return { rows: c ? [{ dims: c.dims }] : [] };
      }
      const count = text.match(/FROM (\w+) WHERE/);
      if (count) return { rows: [{ n: cols[count[1]].stored }] };
      const alter = text.match(/ALTER TABLE (\w+) ALTER COLUMN embedding TYPE vector\((\d+)\)/);
      if (alter) { cols[alter[1]].dims = Number(alter[2]); return { rows: [] }; }
      throw new Error(`unexpected SQL: ${text}`);
    };
    return { query, sql };
  }

  it('an empty column is resized to the model; one holding vectors is left alone and named', async () => {
    const cols = { user_memory: { dims: 1536, stored: 0 }, memory_chunks: { dims: 1536, stored: 12 } };
    const { query, sql } = db(cols);
    const r = await E.alignVectorColumns(query, 1024);
    expect(cols.user_memory.dims).toBe(1024);
    expect(cols.memory_chunks.dims).toBe(1536);
    expect(r.changed).toEqual(['user_memory.embedding: 1536 -> 1024']);
    expect(r.problems).toEqual([expect.stringContaining('memory_chunks.embedding holds 12 vector(s) of 1536 numbers and the embedding model gives 1024')]);
    expect(sql.filter((s) => s.startsWith('ALTER'))).toEqual(['ALTER TABLE user_memory ALTER COLUMN embedding TYPE vector(1024)']);
  });

  it('columns already the model\'s size are not touched', async () => {
    const { query, sql } = db({ user_memory: { dims: 1024, stored: 5 }, memory_chunks: { dims: 1024, stored: 0 } });
    expect(await E.alignVectorColumns(query, 1024)).toEqual({ changed: [], problems: [] });
    expect(sql.every((s) => s.includes('pg_attribute'))).toBe(true);
  });
});

describe('attachment search on a server\'s own CPU', () => {
  const aiPath = require.resolve('../aiServices');
  const ragPath = require.resolve('../rag');
  let saved, R, calls;
  const env = {};
  beforeAll(() => {
    saved = require.cache[aiPath];
    require.cache[aiPath] = { id: aiPath, filename: aiPath, loaded: true, exports: {
      getBatchEmbeddings: async (texts, _u, opts = {}) => { calls.push({ n: texts.length, kind: opts.kind || 'document' }); return texts.map((t) => [/Acme/.test(t) ? 1 : 0, 1]); },
    } };
    delete require.cache[ragPath];
    R = require('../rag');
  });
  afterAll(() => { if (saved) require.cache[aiPath] = saved; else delete require.cache[aiPath]; delete require.cache[ragPath]; });
  afterEach(() => {
    for (const k of ['EMBEDDINGS_PROVIDER', 'EMBEDDINGS_RAG_MAX_TEXTS']) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  });
  const set = (k, v) => { if (!(k in env)) env[k] = process.env[k]; process.env[k] = v; };

  const DOC = `${'Plain sentence about nothing much. '.repeat(300)}The Acme renewal is $32 a seat. ${'More filler text here. '.repeat(100)}`;

  it('the question is searched as a query, the chunks as text', async () => {
    calls = [];
    const out = await R.retrieveRelevantChunks('what is the Acme price?', DOC);
    expect(out).toContain('The Acme renewal is $32 a seat.');
    expect(calls.filter((c) => c.kind === 'query')).toEqual([{ n: 1, kind: 'query' }]);
    expect(calls.filter((c) => c.kind === 'document').reduce((a, c) => a + c.n, 0)).toBe(R.chunkText(DOC).length);
  });

  it('more chunks than the server embeds while a command waits: no search, the attachment goes whole', async () => {
    set('EMBEDDINGS_PROVIDER', 'tei');
    set('EMBEDDINGS_RAG_MAX_TEXTS', '10');
    calls = [];
    expect(R.chunkText(DOC).length).toBeGreaterThan(10);
    expect(await R.retrieveRelevantChunks('what is the Acme price?', DOC)).toBe(DOC);
    expect(calls).toEqual([]);
  });

  it('Voyage is never too slow: the same attachment is searched', async () => {
    set('EMBEDDINGS_RAG_MAX_TEXTS', '10');
    calls = [];
    expect(await R.retrieveRelevantChunks('what is the Acme price?', DOC)).not.toBe(DOC);
    expect(calls.length).toBeGreaterThan(0);
  });
});
