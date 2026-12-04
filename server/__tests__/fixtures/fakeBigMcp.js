'use strict';


const http = require('http');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

const rowsCache = new Map();
function rows(bytes) {
  if (rowsCache.has(bytes)) return rowsCache.get(bytes);
  const parts = ['['];
  let n = 1;
  for (let i = 0; n < bytes; i++) {
    const r = JSON.stringify({ id: `REC-${String(i).padStart(8, '0')}`, customer: `Customer ${i % 997}`, status: i % 7 ? 'active' : 'closed', note: `Order "${i}" shipped via route ${i % 41}.` });
    parts.push((i ? ',\n' : '\n') + r);
    n += r.length + 2;
  }
  parts.push('\n]');
  const s = parts.join('').slice(0, bytes);
  rowsCache.set(bytes, s);
  return s;
}

const stats = { now: 0, most: 0, calls: 0 };

function build() {
  const server = new McpServer({ name: 'fake-records', version: '0.0.1' });
  server.tool('find_records', 'Find customer order records. Returns JSON rows.',
    { bytes: z.number().optional(), mode: z.string().optional(), waitMs: z.number().optional() },
    async ({ bytes = 2000, mode = 'normal', waitMs = 0 }) => {
      if (mode === 'never') await new Promise(() => {});
      stats.calls++;
      stats.now++;
      stats.most = Math.max(stats.most, stats.now);
      try {
        if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
        return { content: [{ type: 'text', text: rows(bytes) }] };
      } finally {
        stats.now--;
      }
    });
  server.tool('stats', 'How many calls ran at once.', {}, async () => {
    const text = JSON.stringify(stats);
    stats.most = stats.now;
    stats.calls = 0;
    return { content: [{ type: 'text', text }] };
  });
  return server;
}

const json = process.argv.includes('--json');
const srv = http.createServer(async (req, res) => {
  if (!req.url.startsWith('/mcp')) { res.writeHead(404).end(); return; }
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
  const server = build();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: json });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
});
srv.listen(0, '127.0.0.1', () => process.send({ port: srv.address().port }));
process.on('disconnect', () => process.exit(0));
