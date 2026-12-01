import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// MCP client support (ADR 0011) — QuickMind's own MCP client, not a pass-
// through to Anthropic's server-side MCP connector (which only works calling
// api.anthropic.com directly; QuickMind routes every model call through
// OpenRouter, ADR 0001). Every MCP tool call is confirm-first, reusing the
// SAME confirm-card plumbing Google's send_email/calendar actions already
// use — these are source-shape assertions pinning that wiring, same style as
// windows-key-hotkey.test.js / quickdot-shortcut-display.test.js.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('ipc/mcp.js — IPC surface mirrors ipc/integrations.js', () => {
  const src = read('ipc', 'mcp.js');

  it('registers list/add/remove/refresh/execute handlers', () => {
    expect(src).toContain("ipcMain.handle('mcp:list-servers'");
    expect(src).toContain("ipcMain.handle('mcp:add-server'");
    expect(src).toContain("ipcMain.handle('mcp:remove-server'");
    expect(src).toContain("ipcMain.handle('mcp:refresh-tools'");
    expect(src).toContain("ipcMain.handle('mcp:execute-tool-call'");
  });

  it('validates server ids as UUIDs before touching the DB', () => {
    expect(src).toContain('UUID_RE');
    const removeFn = src.slice(src.indexOf("'mcp:remove-server'"), src.indexOf("'mcp:remove-server'") + 300);
    expect(removeFn).toMatch(/!id \|\| !UUID_RE\.test\(id\)/);
    const callFn = src.slice(src.indexOf("'mcp:execute-tool-call'"), src.indexOf("'mcp:execute-tool-call'") + 400);
    expect(callFn).toMatch(/!serverId \|\| !UUID_RE\.test\(serverId\)/);
  });
});

describe('ipc/auth.js — MCP app-bound connect reuses the SAME loopback receiver', () => {
  const src = read('ipc', 'auth.js');

  it('exports connectMcpServerAppBound alongside the fixed-provider one (and the organization\'s, ADR 0040)', () => {
    expect(src).toContain('return { connectIntegrationAppBound, connectMcpServerAppBound, connectCompanyMcpAppBound, checkExistingSessionMfa };');
  });

  it('an organization\'s data source signs in through the loopback only, at the enterprise routes (ADR 0040)', () => {
    const at = src.indexOf('async function connectCompanyMcpAppBound');
    const fn = src.slice(at, src.indexOf('async function postAuthSync', at));
    // Compass and servers like it accept nothing but a localhost redirect, and
    // a company's app has no quickmind:// scheme.
    expect(fn).toContain('const redirectUri = `http://127.0.0.1:${LOOPBACK_PORT}/oauth-callback`;');
    expect(fn).not.toContain('quickmind://');
    expect(fn).toContain("_integrationApiCall('POST', '/api/enterprise/mcp-servers', { ...add, redirectUri })");
    expect(fn).toContain("_integrationApiCall('POST', `/api/enterprise/mcp-servers/${encodeURIComponent(String(id || ''))}/sign-in`, { redirectUri })");
    expect(fn).toContain("completePath: `/api/enterprise/mcp-servers/${encodeURIComponent(serverId)}/complete`");
    expect(fn).toMatch(/kind: 'company'/);
    // Its result goes to the organization's lists, not a person's.
    expect(src).toContain("company ? ['org-mcp-updated', 'org-mcp-error'] : ['mcp-servers-updated', 'mcp-connect-error']");
  });

  it('a company\'s app lands on a page in the company\'s name, never QuickMind\'s hosted one (ADR 0037)', () => {
    expect(src).toMatch(/function _hostedLanding\(which\) \{[\s\S]{0,160}if \(_companyName\(\)\) return null;/);
    // Signed in (a company's Microsoft sign-in, ADR 0043) or connected: either in the company's name.
    expect(src).toContain("res.end(u.pathname === '/signed-in'\n            ? (company ? signedInHtml(company) : SUCCESS_HTML)\n            : (company ? integrationSuccessHtml(company) : INTEGRATION_SUCCESS_HTML));");
  });

  it('POSTs /api/mcp/servers (create + start OAuth) before opening the browser', () => {
    const fn = src.slice(src.indexOf('async function connectMcpServerAppBound'), src.indexOf('async function connectMcpServerAppBound') + 2200);
    expect(fn).toContain("_integrationApiCall('POST', '/api/mcp/servers'");
    expect(fn).toContain('shell.openExternal(authorizeUrl)');
    // A server that needs no interactive auth resolves without ever opening a browser.
    expect(fn).toMatch(/if \(!authorizeUrl\)[\s\S]{0,150}alreadyAuthorized: true/);
  });

  it('handleIntegrationCallback checks the MCP pending slot BEFORE falling through to "no pending connect flow"', () => {
    const fn = src.slice(src.indexOf('async function handleIntegrationCallback'), src.indexOf('async function handleIntegrationCallback') + 4000);
    const idxMcpBranch = fn.indexOf('pendingMcp && oauthState === pendingMcp.state');
    const idxNoPending = fn.indexOf('callback arrived but no pending connect flow');
    expect(idxMcpBranch).toBeGreaterThan(0);
    expect(idxNoPending).toBeGreaterThan(idxMcpBranch);
  });

  it('completes via the MCP-specific endpoint, not /api/integrations/complete', () => {
    const fn = src.slice(src.indexOf('pendingMcp && oauthState === pendingMcp.state'), src.indexOf('pendingMcp && oauthState === pendingMcp.state') + 1200);
    expect(fn).toMatch(/\/api\/mcp\/servers\/\$\{encodeURIComponent\(pendingMcp\.serverId\)\}\/complete/);
  });
});

describe('preload — MCP channels exposed on both the overlay and strip bridges', () => {
  it('preload.js exposes the full MCP server-management surface', () => {
    const src = read('preload.js');
    expect(src).toContain("ipcRenderer.invoke('mcp:list-servers')");
    expect(src).toContain("ipcRenderer.invoke('mcp:add-server'");
    expect(src).toContain("ipcRenderer.invoke('mcp:remove-server'");
    expect(src).toContain("ipcRenderer.invoke('mcp:execute-tool-call'");
    expect(src).toContain("ipcRenderer.on('mcp-servers-updated'");
    expect(src).toContain("ipcRenderer.on('mcp-connect-error'");
  });

  it('preload-strip.js exposes execution only (the strip confirms and runs, it does not manage servers)', () => {
    const src = read('preload-strip.js');
    expect(src).toContain('executeMcpToolCall');
    expect(src).toContain("ipcRenderer.invoke(\"mcp:execute-tool-call\"");
  });
});

describe('src/overlay/settings.js — MCP Servers in the ACTUAL Settings → Connect tab', () => {
  // overlay.html has TWO separate Connect UIs: the legacy #integrationsView
  // (int-grid, integrations.js) and the current Settings modal's
  // #qmPanelConnect / #qmConnectList (settings.js) — the one the app actually
  // navigates to from the sidebar's "Settings" entry. MCP support must live
  // in whichever one is reachable, not just the legacy one.
  const src = read('src', 'overlay', 'settings.js');

  it('is a section separate from the fixed OAuth catalog (INT_PROVIDERS), inserted after #qmConnectList', () => {
    expect(src).toContain("el.id = 'mcpConnectSection'");
    // Anchored below "Use QuickMind in your AI apps" when that rendered first
    // (ADR 0014), else directly after the list — still its own section.
    expect(src).toContain("const anchor = $('aiAppsSection') || list;");
    expect(src).toContain("anchor.parentElement.insertBefore(el, anchor.nextSibling)");
  });

  it('loads on the same entry point as the fixed-provider list (loadConnectTab)', () => {
    const fn = src.slice(src.indexOf('async function loadConnectTab'), src.indexOf('\n}\n', src.indexOf('async function loadConnectTab')));
    expect(fn).toContain('loadMcpServersTab();');
  });

  it('add flow collects name + server URL and never silently no-ops on empty input', () => {
    expect(src).toContain('mcpNameInput');
    expect(src).toContain('mcpUrlInput');
    expect(src).toMatch(/if \(!name \|\| !url\)/);
  });

  it('remove requires an explicit confirm dialog, same as disconnecting a fixed provider', () => {
    const idx = src.indexOf("querySelectorAll('[data-mcp-remove]')");
    const fn = src.slice(idx, idx + 700);
    expect(fn).toContain('qmConfirm');
    expect(fn).toContain('window.electronAPI.removeMcpServer(id)');
  });

  it('polls pending servers while the Connect panel is open, mirroring the fixed-provider poll', () => {
    const fn = src.slice(src.indexOf('function startConnectPolling'), src.indexOf('\n}\n', src.indexOf('function startConnectPolling')));
    expect(fn).toMatch(/_mcpServers\.some\(s => s\.status === 'pending'\)/);
    expect(fn).toContain('loadMcpServersTab()');
  });
});

describe('src/overlay/integrations.js — MCP Servers section (legacy #integrationsView surface)', () => {
  const src = read('src', 'overlay', 'integrations.js');

  it('is a SEPARATE section from the fixed OAuth provider catalog (INT_PROVIDERS)', () => {
    expect(src).not.toMatch(/mcp:\s*\{[^}]*name:/); // never added as a fake INT_PROVIDERS entry
    expect(src).toContain('MCP Servers');
    expect(src).toContain("el.id = 'mcpSection'");
  });

  it('add flow collects name + server URL and never silently no-ops on empty input', () => {
    expect(src).toContain('mcpNameInput');
    expect(src).toContain('mcpUrlInput');
    expect(src).toMatch(/if \(!name \|\| !url\)/);
  });

  it('remove requires an explicit confirm dialog, same as disconnecting a fixed provider', () => {
    const idx = src.indexOf("querySelectorAll('[data-mcp-remove]')");
    const fn = src.slice(idx, idx + 700);
    expect(fn).toContain('qmConfirm');
    expect(fn).toContain('window.electronAPI.removeMcpServer(id)');
  });

  it('renders status text without a fixed-provider ready flag driving it (pending/connected/error are server-reported)', () => {
    expect(src).toContain("s.status === 'connected'");
    expect(src).toContain("s.status === 'error'");
  });
});

describe('confirm-first card — MCP tool calls never auto-execute', () => {
  it('the strip card only sends on the Send click, routes to executeMcpToolCall for mcp_tool_call', () => {
    const src = squeeze(read('src', 'strip', 'ipc-handlers.js'));
    expect(src).toContain("mcp_tool_call:{icon:'🔌',title:'Runtool?'}");
    expect(src).toMatch(/\(a\.type==='mcp_tool_call'\)\?awaitwindow\.stripAPI\.executeMcpToolCall\(a\.mcpServerId,a\.toolName,a\.arguments\|\|\{\}\)/);
  });

  it('the chat overlay card is generic (arbitrary tool arguments), built only on Send, and cancel never calls the API', () => {
    const src = read('src', 'overlay', 'ipc-handlers.js');
    const fn = src.slice(src.indexOf('function buildMcpToolCard'), src.indexOf('function buildMcpToolCard') + 2200);
    expect(fn).toContain('cardButton({ label: \'Cancel\'');
    expect(fn).toContain('cardButton({ label: \'Send\'');
    // Cancel's handler never reaches executeMcpToolCall — only Send's does.
    const cancelBlock = fn.slice(fn.indexOf('cancelBtn.addEventListener'), fn.indexOf('sendBtn.addEventListener'));
    expect(cancelBlock).not.toContain('executeMcpToolCall');
    expect(fn).toContain('window.electronAPI.executeMcpToolCall(action.mcpServerId, toolName, args)');
  });

  it('onActionPending dispatches BOTH send_email and mcp_tool_call, and nothing else', () => {
    const src = read('src', 'overlay', 'ipc-handlers.js');
    const fn = src.slice(src.indexOf('window.electronAPI.onActionPending'), src.indexOf('} else return;', src.indexOf('window.electronAPI.onActionPending')) + 20);
    expect(fn).toContain("action.type === 'send_email'");
    expect(fn).toContain("action.type === 'mcp_tool_call'");
    // (calendar and save_to_drive have their own confirm cards too — every
    // branch builds a card; anything unknown still falls to `else return`)
    expect(fn).toMatch(/else return;/);
  });
});
