'use strict';

const http = require('http');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

function build() {
  const server = new McpServer({ name: 'fake-jobs', version: '0.0.1' });
  server.tool('start_export', 'Start a long export.', { year: z.number().optional() }, async () => ({
    content: [{ type: 'text', text: JSON.stringify({ job: { id: 'big:30000', poll_tool: 'get_result', after_seconds: 5 } }) }],
  }));
  server.tool('get_result', 'Check a job.', { job_id: z.string() }, async ({ job_id: id }) => {
    if (id === 'slow') await new Promise(() => {});
    if (id === 'running') return { content: [{ type: 'text', text: JSON.stringify({ job: { status: 'running', progress: 'half' } }) }] };
    const n = Number(String(id).split(':')[1]) || 10;
    return { content: [{ type: 'text', text: JSON.stringify({ job: { status: 'done', result: 'r'.repeat(n) } }) }] };
  });
  return server;
}

const srv = http.createServer(async (req, res) => {
  if (!req.url.startsWith('/mcp')) { res.writeHead(404).end(); return; }
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
  const server = build();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
});
srv.listen(0, '127.0.0.1', () => process.send({ port: srv.address().port }));
process.on('disconnect', () => process.exit(0));
