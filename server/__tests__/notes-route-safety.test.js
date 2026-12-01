import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import '../asyncErrors.js';
import * as V from '../middleware/validate.js';

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

/**
 * Measured before the fix, with this repo's express + validate.js: an async
 * route that threw a ValidationError at its top (a 50 001-char note body)
 * either EXITED THE PROCESS (Node 22, no rejection listener) or hung the
 * request until the client's 10 s timeout (with Sentry's listener). Either
 * way the desktop showed "Auto Saved".
 */
describe('a rejected async route answers 400, not a crash or a hang', () => {
  function serve(app) {
    return new Promise((resolve) => {
      const srv = http.createServer(app).listen(0, () => resolve(srv));
    });
  }
  function post(srv, urlPath, body) {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = http.request({ port: srv.address().port, path: urlPath, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, (res) => {
        let raw = ''; res.on('data', (c) => { raw += c; }); res.on('end', () => resolve({ status: res.statusCode, body: raw }));
      });
      req.on('error', reject);
      req.setTimeout(2000, () => req.destroy(new Error('TIMEOUT')));
      req.end(payload);
    });
  }

  it('with asyncErrors installed, a validation throw in an async handler becomes a 400', async () => {
    const app = express();
    app.use(express.json());
    app.post('/x', async (req) => { V.str(req.body.body, 'body', { max: 5 }); });
    // The global handler from server/index.js, in shape.
    app.use((err, req, res, _next) => { res.status(err.status || 500).json({ error: err.message }); });
    const srv = await serve(app);
    try {
      const r = await post(srv, '/x', { body: 'x'.repeat(6) });
      expect(r.status).toBe(400);
      expect(JSON.parse(r.body).error).toMatch(/exceeds maximum length/);
    } finally { srv.close(); }
  });

  it('is installed before any router in index.js', () => {
    const src = read('index.js');
    const at = src.indexOf("require('./asyncErrors')");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(src.indexOf("require('./routes/"));
  });

  it('notes.js validates inside the try in every handler that validates', () => {
    const src = read('routes/notes.js');
    // For each V.* call, the nearest preceding `try {` must be closer than the
    // nearest preceding `router.` — i.e. the call sits inside the handler's try.
    for (const m of src.matchAll(/V\.(str|id|optStr)\(/g)) {
      const before = src.slice(0, m.index);
      expect(before.lastIndexOf('try {'), `V.${m[1]} at ${m.index} is outside the try`).toBeGreaterThan(before.lastIndexOf('router.'));
    }
  });
});

describe('PUT /api/notes/:id refuses a stale save (409) rather than overwriting', () => {
  const src = read('routes/notes.js');

  it('the UPDATE is conditional on base_updated_at when the client sends one', () => {
    expect(src).toMatch(/\$5::timestamptz IS NULL/);
    // Millisecond precision on both sides — the column is µs, the client's
    // copy came through JSON as ms; an exact compare would 409 every save.
    expect(src).toMatch(/date_trunc\('milliseconds', updated_at\) = date_trunc\('milliseconds', \$5::timestamptz\)/);
    expect(src).toMatch(/base_updated_at/);
  });

  it('distinguishes gone (404) from changed (409 with the current note)', () => {
    expect(src).toMatch(/status\(404\)\.json\(\{ error: 'Note not found' \}\)/);
    expect(src).toMatch(/status\(409\)\.json\(\{ error: [^}]*note: cur\.rows\[0\] \}\)/);
  });

  it('the desktop client sends the base and surfaces the 409 body', () => {
    const api = read('apiClient.js');
    expect(api).toMatch(/payload\.base_updated_at = baseUpdatedAt/);
    expect(api).toMatch(/err\.body = JSON\.parse\(raw\)/);
    // Note saves must NOT go through the blind offline queue.
    expect(api).toMatch(/'\/api\/notes', \{ title, body \}, \{ noQueue: true \}/);
    expect(api).toMatch(/payload, \{ noQueue: true \}/);
  });

  it('the limits are named once and used in every validator', () => {
    // Source-shape: requiring routes/notes.js pulls in the DB and auth config.
    expect(src).toMatch(/const TITLE_MAX = 500;/);
    expect(src).toMatch(/const BODY_MAX {2}= 50000;/);
    expect(src).not.toMatch(/max: 500 \}/);
    expect(src).not.toMatch(/max: 50000 \}/);
  });
});
