import { describe, it, expect } from 'vitest';

// integrations/dataFetchers.js's formatIntegrationContext() — extended for MCP
// tools (ADR 0011) the same way Google's write actions already work: each
// connected server's cached tools become PROPOSABLE ACTION_JSON lines in the
// system prompt. A pure function (no DB), so — unlike most of this
// integrations/ code — it gets a real behavior test, not just source-shape.
const { formatIntegrationContext } = await import('../integrations/dataFetchers.js');

describe('formatIntegrationContext — MCP tools become proposable actions', () => {
  it('emits one ACTION_JSON line per tool, carrying mcpServerId/serverName/toolName', () => {
    const mcpServers = [
      {
        id: 'srv-123', name: 'Notion',
        tools: [{ name: 'create_page', description: 'Create a Notion page', inputSchema: { properties: { title: {}, parent: {} } } }],
      },
    ];
    const out = formatIntegrationContext([], [], mcpServers);
    expect(out).toContain('ACTION_JSON:{"type":"mcp_tool_call","mcpServerId":"srv-123","serverName":"Notion","toolName":"create_page"');
    expect(out).toContain('"title":"..."');
    expect(out).toContain('"parent":"..."');
    expect(out).toContain('Create a Notion page');
  });

  it('produces no arguments hint when a tool has no inputSchema properties', () => {
    const mcpServers = [{ id: 's1', name: 'Bare', tools: [{ name: 'ping', description: '', inputSchema: {} }] }];
    const out = formatIntegrationContext([], [], mcpServers);
    expect(out).toContain('"toolName":"ping","arguments":{}}');
  });

  it('is a no-op (no ACTIONS block at all) when there are no connected providers or MCP servers', () => {
    expect(formatIntegrationContext([], [], [])).not.toContain('ACTIONS —');
  });

  it('MCP action lines coexist with Google action lines — both surfaces present at once', () => {
    const out = formatIntegrationContext([], ['google'], [{ id: 's1', name: 'Linear', tools: [{ name: 'create_issue', description: '', inputSchema: {} }] }]);
    expect(out).toContain('"type":"send_email"');
    expect(out).toContain('"type":"mcp_tool_call"');
  });

  it('never claims a tool is CONNECTED APPS live data — it only lists it as a proposable ACTION', () => {
    const mcpServers = [{ id: 's1', name: 'X', tools: [{ name: 't', description: '', inputSchema: {} }] }];
    const out = formatIntegrationContext([], [], mcpServers);
    // The CONNECTED APPS section header only appears when `lines` (live data)
    // is non-empty — an MCP tool alone must not be presented as live data.
    expect(out).not.toContain('CONNECTED APPS — live data');
  });
});
