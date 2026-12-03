import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const sse = (o) => `data: ${JSON.stringify(o)}\n\n`;
const HB = ':hb\n\n';

let script = [];
let server;
let port;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      if (req.url !== '/api/ai/command') { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const step of script) {
        if (step === 'drop') { req.socket.destroy(); return; }
        res.write(step);
        await new Promise((r) => setTimeout(r, 5));
      }
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
afterAll(() => new Promise((r) => server.close(r)));

function client() {
  process.env.API_BASE_URL = `http://127.0.0.1:${port}`;
  const p = require.resolve('../apiClient.js');
  delete require.cache[p];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const c = require(p);
  c.setAuthToken(null);
  return c;
}

async function collect(stream) {
  const out = [];
  for await (const ev of stream) if (ev.type !== 'stream_req') out.push(ev);
  return out;
}

describe('the keep-alive', () => {
  it('reaches onAlive, once per comment, in order with the answer', async () => {
    script = [HB, HB, sse({ type: 'chunk', content: 'Hel' }), HB, sse({ type: 'chunk', content: 'lo' }), sse({ type: 'done' })];
    const c = client();
    const heard = [];
    const evs = [];
    for await (const ev of c.streamAICommand({ command: 'write the file' }, undefined, { onAlive: () => heard.push(`alive@${evs.length}`) })) {
      if (ev.type !== 'stream_req') evs.push(ev.type);
    }
    expect(heard).toEqual(['alive@0', 'alive@0', 'alive@1']);
    expect(evs).toEqual(['chunk', 'chunk', 'done']);
  });

  it('is not an event: the stream yields exactly what it did before', async () => {
    script = [HB, sse({ type: 'chunk', content: 'Hi' }), HB, sse({ type: 'done' })];
    const withHook = await collect(client().streamAICommand({ command: 'x' }, undefined, { onAlive: () => {} }));
    const without = await collect(client().streamAICommand({ command: 'x' }));
    expect(withHook).toEqual(without);
    expect(withHook.map((e) => e.type)).toEqual(['chunk', 'done']);
  });

  it('is not content: a stream that dies after only keep-alives fails as one that never started', async () => {
    script = [HB, HB, 'drop'];
    let heard = 0;
    const evs = [];
    let threw = null;
    try {
      for await (const ev of client().streamAICommand({ command: 'x' }, undefined, { onAlive: () => { heard++; } })) {
        if (ev.type !== 'stream_req') evs.push(ev.type);
      }
    } catch (e) { threw = e; }
    expect(evs).not.toContain('interrupted');
    expect(threw || evs.includes('error') || evs.length === 0).toBeTruthy();
    expect(heard).toBe(2);
  });

  it("a hook that throws never breaks the stream", async () => {
    script = [HB, sse({ type: 'chunk', content: 'ok' }), sse({ type: 'done' })];
    const evs = await collect(client().streamAICommand({ command: 'x' }, undefined, { onAlive: () => { throw new Error('boom'); } }));
    expect(evs.map((e) => e.type)).toEqual(['chunk', 'done']);
  });
});

describe('the server sends it', () => {
  it('every 15 s on the command stream, from the start until the response closes', () => {
    const src = read('server/routes/ai.js');
    expect(src).toMatch(/const _heartbeat = keepAlive\(res\);/);
    const helper = read('server/sseKeepAlive.js');
    expect(helper).toMatch(/ms = 15000/);
    expect(helper).toMatch(/res\.write\(':hb\\n\\n'\)/);
  });
});
