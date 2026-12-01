import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const SCRIPT = path.join(D, 'scripts', 'reidentify-speakers.js');
const { planChanges, latestBundle, meetingFor, batches } = req(SCRIPT);

/**
 * RE-RUN THE SPEAKER PASS ON A SAVED MEETING, AND PUT THE NAMES IN ITS TRANSCRIPT.
 *
 * `scripts/reidentify-speakers.js` replays a meeting's bundle (its far-end audio, kept 7 days)
 * through the app's stop pipeline, then names the saved transcript's "Others" / "Speaker N"
 * lines through the meeting view's own fix route. A name already there stays: a hand fix
 * always, any other name unless --replace-named.
 */

describe('which lines get which name', () => {
  const replayed = [
    { speaker: 'Dana Ruiz', start: 0, end: 30 },
    { speaker: 'Speaker 2', start: 30, end: 60 },
    { speaker: 'Lee Park', start: 60, end: 90 },
  ];
  const saved = [
    { speaker: 'others', start: 2, end: 8 },          // 0: named now
    { speaker: 'Me', start: 9, end: 12 },             // 1: the mic side: never
    { speaker: 'Speaker 3', start: 14, end: 20 },     // 2: named now
    { speaker: 'others', start: 32, end: 40 },        // 3: the pass has no name either
    { speaker: 'Lee Park', start: 62, end: 70 },      // 4: already right
    { speaker: 'Sam Ito', start: 72, end: 78 },       // 5: another name, from the app
    { speaker: 'Ann Wu', start: 80, end: 86, fixedBy: 'user' },   // 6: another name, fixed by hand
  ];

  it('names the unnamed lines, leaves names and the mic side alone', () => {
    const p = planChanges(saved, replayed);
    expect(p.changes).toEqual([{ index: 0, speaker: 'Dana Ruiz' }, { index: 2, speaker: 'Dana Ruiz' }]);
    expect(p).toMatchObject({ kept: 1, unnamed: 1, held: 2 });
    expect(p.groups).toEqual([{ from: 'others', to: 'Dana Ruiz', n: 1 }, { from: 'Speaker 3', to: 'Dana Ruiz', n: 1 }]);
  });

  it('--replace-named changes a name the app gave, never one fixed by hand', () => {
    const p = planChanges(saved, replayed, { replaceNamed: true });
    expect(p.changes).toContainEqual({ index: 5, speaker: 'Lee Park' });
    expect(p.changes.find((c) => c.index === 6)).toBeUndefined();
    expect(p.held).toBe(1);
  });

  it('in requests the server takes, 200 changes at most', () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ index: i, speaker: 'X' }));
    expect(batches(many).map((b) => b.length)).toEqual([200, 200, 50]);
  });
});

describe('which meeting', () => {
  it('the newest bundle whose audio is still kept', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'qm-reid-'));
    try {
      const mk = (name, files) => { mkdirSync(path.join(root, name)); for (const f of files) writeFileSync(path.join(root, name, f), 'x'); };
      mk('2026-10-18T16-16-51-648Z', ['far-end.pcm', 'segments.json', 'meta.json']);
      mk('2026-10-19T09-00-00-000Z', ['far-end.pcm', 'segments.json']);
      mk('2026-10-20T10-00-00-000Z', ['segments.json', 'meta.json']);   // its audio is gone
      writeFileSync(path.join(root, '2026-10-21T10-00-00-000Z.zip'), 'zip');
      expect(path.basename(latestBundle(root))).toBe('2026-10-19T09-00-00-000Z');
      expect(latestBundle(path.join(root, 'nope'))).toBe(null);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("meta.json's id, else the saved meeting that started within two minutes of the bundle", () => {
    const t = Date.parse('2026-10-18T16:16:51.648Z');
    const list = [{ id: 'a', started_at: '2026-10-18T15:00:00Z' }, { id: 'b', started_at: '2026-10-18T16:17:30Z' }];
    expect(meetingFor({ meetingId: 'm-9' }, t, list)).toBe('m-9');
    expect(meetingFor({}, t, list)).toBe('b');
    expect(meetingFor({}, t, [{ id: 'a', started_at: '2026-10-18T15:00:00Z' }])).toBe(null);
  });
});

describe('the run, against a fake server', () => {
  // The sidecar, faked: one voice everywhere, so the one remote participant names it (the 1:1 rule).
  const FAKE = `
const fs = require('fs'); let b = '';
process.stdin.on('data', (d) => { b += d; });
process.stdin.on('end', () => {
  const q = JSON.parse(b); const sec = fs.statSync(q.pcmPath).size / 32000;
  const from = q.mode === 'chunk' ? q.ownFrom : 0, to = q.mode === 'chunk' ? (q.final ? sec : Math.min(sec, q.ownTo)) : sec;
  const regions = []; for (let t = 0; t < to; t += 10) regions.push({ start: t, end: Math.min(to, t + 10), speaker: 0 });
  const msg = { type: 'regions', regions, speakers: 1, centroids: [[1, 0]] };
  if (q.mode === 'chunk') msg.chunk = { ownFrom: from, ownTo: to, pending: null, coveredSec: to, committed: 1, final: !!q.final };
  process.stdout.write(JSON.stringify(msg) + '\\n');
});`;
  // The saved transcript: the bundle's copy (as recorded) and the server's (since fixed by hand once).
  const RECORDED = [
    { speaker: 'others', text: 'a', start: 2, end: 8 },
    { speaker: 'Me', text: 'b', start: 9, end: 12 },
    { speaker: 'others', text: 'c', start: 20, end: 26 },
    { speaker: 'others', text: 'd', start: 100, end: 106 },
    { speaker: 'others', text: 'e', start: 200, end: 205 },
  ];
  const SERVER = RECORDED.map((s, i) => (i === 3 ? { ...s, speaker: 'Lee Park', fixedBy: 'user' } : { ...s }));

  function setup() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-reid-run-'));
    const bundle = path.join(dir, '2026-10-18T16-16-51-648Z');
    mkdirSync(bundle);
    writeFileSync(path.join(bundle, 'far-end.pcm'), Buffer.alloc(250 * 32000));
    writeFileSync(path.join(bundle, 'segments.json'), JSON.stringify(RECORDED));
    writeFileSync(path.join(bundle, 'meta.json'), JSON.stringify({ meetingId: 'm-1', startedAt: '2026-10-18T16:16:51.648Z', engine: 'mac-native' }));
    writeFileSync(path.join(bundle, 'observations.ndjson'), [
      { meta: { startedAtEpochMs: Date.parse('2026-10-18T16:16:51.648Z') } },
      { participant: { pid: 'p0', name: 'Me', self: true } },
      { participant: { pid: 'p1', name: 'Dana Ruiz', self: false } },
      { obs: { tMs: 1000, wallMs: Date.parse('2026-10-18T16:16:52.648Z'), speaking: [], muted: [] } },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const models = path.join(dir, 'models');
    mkdirSync(models);
    writeFileSync(path.join(models, 'sherpa-pyannote-segmentation-3-0.onnx'), 'x');
    writeFileSync(path.join(models, 'nemo_en_titanet_small.onnx'), 'x');
    writeFileSync(path.join(dir, 'fake.js'), FAKE);
    return { dir, bundle, models, sidecar: path.join(dir, 'fake.js') };
  }

  function server() {
    const seen = [];
    const srv = http.createServer((rq, rs) => {
      let body = '';
      rq.on('data', (d) => { body += d; });
      rq.on('end', () => {
        seen.push({ method: rq.method, url: rq.url, auth: rq.headers.authorization, body: body ? JSON.parse(body) : null });
        const send = (code, j) => { rs.writeHead(code, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(j)); };
        if (rq.method === 'GET' && rq.url === '/api/meetings/m-1') return send(200, { id: 'm-1', title: 'Weekly sync', transcript_json: SERVER });
        if (rq.method === 'PATCH' && rq.url === '/api/meetings/m-1/segments') return send(200, { ok: true, applied: JSON.parse(body).changes.length });
        send(404, { error: 'not here' });
      });
    });
    return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, seen, base: `http://127.0.0.1:${srv.address().port}` })));
  }

  const run = (f, base, extra = []) => new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, f.bundle, '--models', f.models, '--sidecar', f.sidecar, ...extra], {
      env: { ...process.env, QM_TOKEN: 'tok-123', API_BASE_URL: base, QM_NODE_BIN: process.execPath, QM_DIARIZE_CHUNKED: '' },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });

  it('names the "others" lines, keeps the hand fix, and writes through the fix route', async () => {
    const f = setup();
    const s = await server();
    try {
      const r = await run(f, s.base, ['--yes']);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/saved as "Weekly sync": 5 lines/);
      expect(r.out).toMatch(/speaker pass: 1 voice\(s\)/);
      expect(r.out).toMatch(/far-end lines: 3 to name now, 0 already right, 0 the pass cannot name, 1 with another name left alone/);
      expect(r.out).toMatch(/others → Dana Ruiz: 3 line\(s\)/);
      expect(r.out).toMatch(/done: 3 line\(s\) named/);
      expect(s.seen.map((x) => `${x.method} ${x.url}`)).toEqual(['GET /api/meetings/m-1', 'PATCH /api/meetings/m-1/segments']);
      expect(s.seen.every((x) => x.auth === 'Bearer tok-123')).toBe(true);
      expect(s.seen[1].body).toEqual({ changes: [{ index: 0, speaker: 'Dana Ruiz' }, { index: 2, speaker: 'Dana Ruiz' }, { index: 4, speaker: 'Dana Ruiz' }] });
    } finally { s.srv.close(); rmSync(f.dir, { recursive: true, force: true }); }
  }, 60000);

  it('--dry-run says what would change and writes nothing', async () => {
    const f = setup();
    const s = await server();
    try {
      const r = await run(f, s.base, ['--dry-run']);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/3 to name now/);
      expect(r.out).toMatch(/dry run: nothing changed/);
      expect(s.seen.map((x) => x.method)).toEqual(['GET']);
    } finally { s.srv.close(); rmSync(f.dir, { recursive: true, force: true }); }
  }, 60000);
});
