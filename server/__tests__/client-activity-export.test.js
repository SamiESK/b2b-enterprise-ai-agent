/**
 * Admin › Activity through the desktop's API client (apiClient.js,
 * enterpriseActivity*; ADR 0037 addendum 2026-11-06, phase 3).
 *
 * The real client against a stand-in API on localhost: the CSV comes back as
 * the server sent it, its byte-order mark and every character included, even
 * one split between two pieces of the response (before, each piece was
 * decoded on its own, and "Zoë" split there came back as "Zo��"); the name
 * the server gave it rides along; and only the filters that say something go
 * in the address.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const CSV = '﻿Person,Email\r\nZoë Ğül,zoe@northwind.example\r\n';
let server;
let port;
const seen = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url.startsWith('/api/enterprise/activity/export')) {
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="activity-people-7d-2026-11-24.csv"' });
      const bytes = Buffer.from(CSV, 'utf8');
      const cut = bytes.indexOf(Buffer.from('ë', 'utf8')) + 1;   // between the two bytes of "ë"
      res.write(bytes.subarray(0, cut));
      setTimeout(() => res.end(bytes.subarray(cut)), 20);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ requests: [{ id: 'r1', name: 'Zoë' }], next: null }));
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

beforeEach(() => { seen.length = 0; vi.restoreAllMocks(); });

describe('the activity console through the client', () => {
  it('the CSV comes back whole: its byte-order mark, a character split between two pieces, and its name', async () => {
    const r = await client().enterpriseActivityExport({ kind: 'people', range: '7d', tz: 'Europe/Berlin' });
    expect(r.text).toBe(CSV);
    expect(r.text.charCodeAt(0)).toBe(0xFEFF);
    expect(r.disposition).toBe('attachment; filename="activity-people-7d-2026-11-24.csv"');
    expect(r.contentType).toMatch(/^text\/csv/);
  });

  it('only the filters that say something go in the address, encoded', async () => {
    const c = client();
    await c.enterpriseActivityExport({ kind: 'requests', range: 'month', tz: 'America/Los_Angeles', status: 'all', feature: '', q: 'zoë & co', userId: '11111111-2222-4333-8444-555555555555' });
    expect(seen[0]).toBe('/api/enterprise/activity/export?kind=requests&range=month&tz=America%2FLos_Angeles&user=11111111-2222-4333-8444-555555555555&q=zo%C3%AB%20%26%20co');
    const page = await c.enterpriseActivityRequests({ range: 'today', tz: 'UTC', status: 'problems', before: '2026-11-24T10:00:00.000000Z|r9' });
    expect(seen[1]).toBe('/api/enterprise/activity/requests?range=today&tz=UTC&status=problems&before=2026-11-24T10%3A00%3A00.000000Z%7Cr9');
    expect(page.requests[0].name).toBe('Zoë');
    await c.enterpriseActivityChanges({});
    expect(seen[2]).toBe('/api/enterprise/activity/changes');
  });
});
