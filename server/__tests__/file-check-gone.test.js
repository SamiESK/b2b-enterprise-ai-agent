import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import http from 'node:http';

const require_ = createRequire(import.meta.url);
const express = require_('express');
const { generateFile } = require_('../fileGenerator');
const Check = require_('../fileCheck');

const over = (n) => Array.from({ length: n }, (_, i) => `growth${i % 7}`).join(' ');
const deck = { type: 'pptx', filename: 'plan.pptx', title: 'Plan', slides: [{ title: 'Everything at once', bullets: Array.from({ length: 14 }, () => over(60)) }] };
const fixed = { ...deck, slides: [{ title: 'Everything at once', bullets: ['A short point'], notes: deck.slides[0].bullets.join(' ') }] };
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

let server;
afterEach(() => new Promise((ok) => (server ? server.close(() => ok()) : ok())));

function serve(answer) {
  const seen = { reqClosedBeforeAsk: null, reqClosed: false, result: null, askSignal: null, closeListeners: null };
  let asked;
  seen.asked = new Promise((ok) => { asked = ok; });
  let finished;
  seen.finished = new Promise((ok) => { finished = ok; });
  const app = express();
  app.use(express.json());
  app.post('/command', async (req, res) => {
    req.on('close', () => { seen.reqClosed = true; });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"chunk","content":"Here is the deck."}\n\n');
    await wait(80);
    const file = await generateFile(deck, []);
    const before = res.listenerCount('close');
    const left = Check.leftSignal(res);
    seen.result = await Check.review({
      spec: deck, file, images: [], build: (s) => generateFile(s, []),
      ask: (sys, msg, opts) => { seen.askSignal = opts.signal; seen.reqClosedBeforeAsk = seen.reqClosed; opts.onStart(); asked(); return answer(opts); },
      signal: left.signal,
    }).finally(left.done);
    seen.closeListeners = res.listenerCount('close') - before;
    if (!res.destroyed) res.end('data: {"type":"done"}\n\n');
    finished();
  });
  return new Promise((ok) => { server = app.listen(0, '127.0.0.1', () => ok({ seen, port: server.address().port })); });
}

function post(port, onFirstData) {
  return new Promise((ok, fail) => {
    const body = JSON.stringify({ command: 'make a deck' });
    const req = http.request({ host: '127.0.0.1', port, path: '/command', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let text = '';
      let first = true;
      res.on('data', (c) => { text += c; if (first) { first = false; if (onFirstData) onFirstData(req); } });
      res.on('end', () => ok(text));
      res.on('error', () => ok(text));
      res.on('aborted', () => ok(text));
    });
    req.on('error', (e) => (e.code === 'ECONNRESET' ? ok('') : fail(e)));
    req.end(body);
  });
}

describe('the fix round hears when the person leaves mid-answer (#171)', () => {
  it('stops the fix call and gives the round up as gone when the client disconnects while the answer streams', async () => {
    const { seen, port } = await serve(() => new Promise(() => {}));
    post(port, async (req) => { await seen.asked; await wait(30); req.destroy(); });
    await seen.finished;
    expect(seen.result).toMatchObject({ round: 'gone', fixed: false });
    expect(seen.askSignal.aborted).toBe(true);
    expect(seen.closeListeners).toBe(0);
  });

  it('a request that stays to the end is not stopped, although its request stream closed as soon as its body was read', async () => {
    const { seen, port } = await serve(async () => { await wait(150); return `[FILE]${JSON.stringify(fixed)}[/FILE]`; });
    const text = await post(port);
    await seen.finished;
    expect(seen.reqClosedBeforeAsk).toBe(true);
    expect(seen.result).toMatchObject({ round: 'done', fixed: true });
    expect(seen.askSignal.aborted).toBe(false);
    expect(seen.closeListeners).toBe(0);
    expect(text).toContain('"type":"done"');
  });

  it('a response already closed before the round starts gives no fix call', async () => {
    const res = { destroyed: true, writableEnded: false, once() {}, removeListener() {} };
    const left = Check.leftSignal(res);
    expect(left.signal.aborted).toBe(true);
    const ended = Check.leftSignal({ destroyed: true, writableEnded: true, once() {}, removeListener() {} });
    expect(ended.signal.aborted).toBe(false);
  });
});
