import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let server;
let port;
const seen = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ url: req.url, app: req.headers['x-qm-app'], update: req.headers['x-qm-update'] });
      if (req.url === '/api/ai/command') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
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
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
  const c = require(p);
  c.setAuthToken(`${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`);
  return c;
}

async function drain(stream) { const it = stream[Symbol.asyncIterator](); while (!(await it.next()).done); }

beforeEach(() => { seen.length = 0; vi.restoreAllMocks(); });

describe('a company\'s app says which app it is', () => {
  it('nothing is sent until main.js says (QuickMind\'s own app never does)', async () => {
    const c = client();
    await c.request('GET', '/api/thing');
    await drain(c.streamAICommand({ command: 'hi' }));
    expect(seen).toEqual([
      { url: '/api/thing', app: undefined, update: undefined },
      { url: '/api/ai/command', app: undefined, update: undefined },
    ]);
  });

  it('its version and platform ride on request() and on the command stream', async () => {
    const c = client();
    c.setClientInfo({ version: '1.0.15', platform: 'darwin' });
    await c.request('GET', '/api/thing');
    await drain(c.streamAICommand({ command: 'hi' }));
    expect(seen.map((s) => s.app)).toEqual(['1.0.15 darwin', '1.0.15 darwin']);
    expect(seen.map((s) => s.update)).toEqual([undefined, undefined]);
  });

  it('the updater adds how the update stands, without touching the version', async () => {
    const c = client();
    c.setClientInfo({ version: '1.0.15', platform: 'win32' });
    c.setClientInfo({ update: 'failed:1.0.16' });
    await c.request('GET', '/api/thing');
    c.setClientInfo({ update: 'downloaded:1.0.16' });
    await drain(c.streamAICommand({ command: 'hi' }));
    c.setClientInfo({ update: 'none' });
    await c.request('GET', '/api/thing');
    expect(seen.map((s) => [s.app, s.update])).toEqual([
      ['1.0.15 win32', 'failed:1.0.16'],
      ['1.0.15 win32', 'downloaded:1.0.16'],
      ['1.0.15 win32', 'none'],
    ]);
  });

  it('a value that is not a version or a state is dropped, never sent as it came', async () => {
    const c = client();
    c.setClientInfo({ version: '1.0.15\r\nx-company-id: evil', platform: 'darwin' });
    c.setClientInfo({ update: 'downloaded:<script>' });
    await c.request('GET', '/api/thing');
    c.setClientInfo({ version: '1.0.15', platform: 'Mac OS X' });
    c.setClientInfo({ update: 'exploded' });
    await c.request('GET', '/api/thing');
    expect(seen.map((s) => [s.app, s.update])).toEqual([[undefined, undefined], ['1.0.15', undefined]]);
  });
});
