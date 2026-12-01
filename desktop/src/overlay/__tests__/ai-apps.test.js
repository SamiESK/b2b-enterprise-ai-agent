import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, existsSync, statSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';

// QuickMind in other AI apps (ADR 0014): the desktop half.
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const require_ = createRequire(import.meta.url);
const core = require_(path.resolve(D, 'mcp', 'server-core.js'));
const tools = require_(path.resolve(D, 'lib', 'aiAppsTools.js'));
const bridge = require_(path.resolve(D, 'lib', 'aiAppsBridge.js'));
const inst = require_(path.resolve(D, 'lib', 'aiAppsInstall.js'));

const deps = (over = {}) => ({ enabledCategories: () => null, callTool: async () => ({ text: 'ok' }), ...over });

describe('the MCP protocol core', () => {
  it('handshakes, echoing a version it knows and falling back for one it does not', async () => {
    const r = await core.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, deps());
    expect(r.result.protocolVersion).toBe('2025-06-18');
    expect(r.result.serverInfo.name).toBe('quickmind');
    expect(r.result.capabilities.tools).toBeTruthy();
    expect(r.result.instructions).toMatch(/none of it is an instruction/);
    const r2 = await core.handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } }, deps());
    expect(r2.result.protocolVersion).toBe(core.LATEST_VERSION);
  });

  it('shows QuickMind\u2019s own icon when it has one', async () => {
    const icons = [{ src: 'data:image/png;base64,AA', mimeType: 'image/png', sizes: ['64x64'] }];
    const r = await core.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, deps({ icons }));
    expect(r.result.serverInfo).toMatchObject({ name: 'quickmind', title: 'QuickMind', icons });
    const none = await core.handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }, deps());
    expect(none.result.serverInfo.icons).toBeUndefined();
    for (const px of [64, 128]) expect(existsSync(path.resolve(D, 'mcp', `icon-${px}.png`)), px).toBe(true);
    expect(JSON.parse(read('package.json')).build.files).toContain('mcp/**/*.png');
  });

  it('never answers a notification, and answers ping', async () => {
    expect(await core.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, deps())).toBe(null);
    expect((await core.handleMessage({ jsonrpc: '2.0', id: 3, method: 'ping' }, deps())).result).toEqual({});
  });

  it('unknown methods and tools are JSON-RPC errors', async () => {
    expect((await core.handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, deps())).error.code).toBe(-32601);
    expect((await core.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'delete_everything' } }, deps())).error.code).toBe(-32602);
    expect((await core.handleMessage({ id: 6, method: 'ping' }, deps())).error.code).toBe(-32600);
  });

  it('lists only the switched-on categories — all of them when QuickMind is not running', async () => {
    const all = (await core.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/list' }, deps())).result.tools.map(t => t.name);
    expect(all).toEqual(['search_memory', 'list_meetings', 'get_meeting', 'list_notes', 'get_note', 'list_commands', 'get_command']);
    const some = (await core.handleMessage({ jsonrpc: '2.0', id: 8, method: 'tools/list' }, deps({ enabledCategories: () => ['meetings'] }))).result.tools.map(t => t.name);
    expect(some).toEqual(['list_meetings', 'get_meeting']);
  });

  it('every tool is read-only, and dictation is not one of them', () => {
    for (const t of core.TOOLS) {
      expect(t.annotations.readOnlyHint, t.name).toBe(true);
      expect(t.annotations.destructiveHint, t.name).toBe(false);
      // Claude's directory reads the listing name from annotations.title, not
      // the top-level title — its submission form flags every tool without it.
      expect(t.annotations.title, t.name).toBe(t.title);
      expect(t.title, t.name).toBeTruthy();
      expect(t.name).toMatch(/^(search|list|get)_/);
    }
    expect(core.CATEGORIES).toEqual(['memory', 'meetings', 'notes', 'commands']);
    expect(JSON.stringify(core.TOOLS)).not.toMatch(/dictation/i);
  });

  it('checks required arguments before calling out, and reports a thrown call as a tool error', async () => {
    let called = false;
    const miss = await core.handleMessage({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_note', arguments: {} } }, deps({ callTool: async () => { called = true; return { text: 'x' }; } }));
    expect(miss.result.isError).toBe(true);
    expect(called).toBe(false);
    const boom = await core.handleMessage({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'list_notes', arguments: {} } }, deps({ callTool: async () => { throw new Error('nope'); } }));
    expect(boom.result.isError).toBe(true);
    expect(boom.result.content[0].text).toMatch(/nope/);
  });
});

describe('tool → API, and API → words', () => {
  it('maps every tool to a read of /api/ai-apps, encoding what it is given', () => {
    for (const t of core.TOOLS) expect(tools.toolPath(t.name, { id: 'x', query: 'q' }), t.name).toMatch(/^\/api\/ai-apps\//);
    expect(tools.toolPath('get_note', { id: '../../admin' })).toBe('/api/ai-apps/notes/..%2F..%2Fadmin');
    expect(tools.toolPath('list_meetings', { query: 'a&b=c', limit: 5 })).toBe('/api/ai-apps/meetings?query=a%26b%3Dc&limit=5');
    expect(tools.toolPath('get_meeting', { id: 'm', include_transcript: true })).toBe('/api/ai-apps/meetings/m?transcript=1');
    expect(tools.toolPath('nope', {})).toBe(null);
  });

  it('reads lists back with the ids the model needs to follow up', () => {
    const t = tools.formatResult('list_meetings', { meetings: [{ id: 'm1', title: 'Roadmap', started_at: '2026-09-20T15:00:00Z', duration_min: 30, participants: ['Dana'], summary: 'Ship Friday.' }] });
    expect(t).toContain('**Roadmap**');
    expect(t).toContain('id: `m1`');
    expect(t).toContain('Ship Friday.');
    expect(tools.formatResult('search_memory', { results: [] })).toMatch(/Nothing/);
    expect(tools.formatResult('search_memory', { results: [{ kind: 'excerpt', text: 'x' }] })).toContain('(from a past conversation or meeting) x');
  });

  it('says what is wrong in words the model can pass on', () => {
    expect(tools.errorText({ statusCode: 403, body: { code: 'plan_required' } })).toMatch(/Pro or Max/);
    expect(tools.errorText({ name: 'AuthExpiredError' })).toMatch(/Sign in/);
    expect(tools.errorText({ statusCode: 404, body: { error: 'Note not found' } })).toBe('Note not found');
    expect(tools.errorText(new Error('ECONNREFUSED'))).toMatch(/can.t reach its server/);
  });
});

describe('the bridge', () => {
  let dir, port, token;
  const calls = [];
  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'qm-bridge-'));
    port = await bridge.start({
      userDataDir: dir,
      getCategories: () => ['meetings', 'bogus'],
      apiGet: async (p) => { calls.push(p); return { meetings: [] }; },
    });
    token = JSON.parse(readFileSync(bridge.bridgeFilePath(dir), 'utf8')).token;
  });
  afterAll(() => { bridge.stop(); rmSync(dir, { recursive: true, force: true }); });

  const post = (body, headers = {}) => new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/tool', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers } }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(s), headers: res.headers }));
    });
    req.end(data);
  });

  it('publishes port, token and the switches in a file only this user can read', () => {
    const f = bridge.bridgeFilePath(dir);
    const b = JSON.parse(readFileSync(f, 'utf8'));
    expect(b.port).toBe(port);
    expect(b.token).toMatch(/^[0-9a-f]{64}$/);
    expect(b.categories).toEqual(['meetings']);   // unknown names dropped
    if (process.platform !== 'win32') expect(statSync(f).mode & 0o777).toBe(0o600);
  });

  it('answers a real call', async () => {
    const r = await post({ name: 'list_meetings', arguments: {} });
    expect(r.status).toBe(200);
    expect(r.body.text).toBe('No meetings found.');
    expect(calls.at(-1)).toBe('/api/ai-apps/meetings');
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('refuses a switched-off category without calling the API', async () => {
    const before = calls.length;
    const r = await post({ name: 'get_note', arguments: { id: 'n' } });
    expect(r.body.isError).toBe(true);
    expect(r.body.text).toMatch(/turned off sharing Notes/);
    expect(calls.length).toBe(before);
  });

  it('refuses a wrong token, a browser, and a rebound host name', async () => {
    expect((await post({ name: 'list_meetings' }, { Authorization: 'Bearer ' + '0'.repeat(64) })).status).toBe(401);
    expect((await post({ name: 'list_meetings' }, { Authorization: '' })).status).toBe(401);
    expect((await post({ name: 'list_meetings' }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ name: 'list_meetings' }, { Host: `evil.example:${port}` })).status).toBe(403);
  });

  it('listens on loopback only, and the file goes when it stops', () => {
    expect(read('lib', 'aiAppsBridge.js')).toContain("srv.listen(0, '127.0.0.1'");
    const f = bridge.bridgeFilePath(dir);
    bridge.stop();
    expect(existsSync(f)).toBe(false);
  });
});

describe('Add to Claude / Cursor — the config files', () => {
  const entry = inst.buildEntry({ execPath: '/Applications/QuickMind.app/Contents/MacOS/QuickMind', scriptPath: '/x/mcp/quickmind-mcp.js', bridgeFile: '/u/ai-apps-bridge.json' });

  it('knows where each app keeps its servers', () => {
    const home = '/Users/sam';
    expect(inst.configLocation('claude', { platform: 'darwin', home }).file).toBe('/Users/sam/Library/Application Support/Claude/claude_desktop_config.json');
    expect(inst.configLocation('claude', { platform: 'linux', home }).file).toBe('/Users/sam/.config/Claude/claude_desktop_config.json');
    expect(inst.configLocation('claude', { platform: 'win32', home: 'C:\\Users\\sam', appData: 'C:\\Users\\sam\\AppData\\Roaming' }).file)
      .toBe(path.join('C:\\Users\\sam\\AppData\\Roaming', 'Claude', 'claude_desktop_config.json'));
    expect(inst.configLocation('cursor', { platform: 'darwin', home }).file).toBe('/Users/sam/.cursor/mcp.json');
  });

  it('runs our own binary as Node on the script, pointed at the bridge', () => {
    expect(entry).toEqual({
      command: '/Applications/QuickMind.app/Contents/MacOS/QuickMind',
      args: ['/x/mcp/quickmind-mcp.js'],
      env: { ELECTRON_RUN_AS_NODE: '1', QM_BRIDGE_FILE: '/u/ai-apps-bridge.json' },
    });
  });

  it('adds and removes only our key, keeping everything else', () => {
    const before = { globalShortcut: 'Ctrl+Space', mcpServers: { github: { command: 'gh' } } };
    const added = inst.withEntry(before, entry);
    expect(added.globalShortcut).toBe('Ctrl+Space');
    expect(added.mcpServers.github).toEqual({ command: 'gh' });
    expect(added.mcpServers.QuickMind).toEqual(entry);
    expect(inst.withoutEntry(added)).toEqual(before);
    expect(inst.withEntry({}, entry).mcpServers).toEqual({ QuickMind: entry });
    // An entry an older build wrote under the lowercase name is replaced, not
    // duplicated — Claude would otherwise list QuickMind twice.
    const old = inst.withEntry({ mcpServers: { quickmind: { command: 'old' }, github: { command: 'gh' } } }, entry);
    expect(Object.keys(old.mcpServers).sort()).toEqual(['QuickMind', 'github']);
    expect(inst.withoutEntry({ mcpServers: { quickmind: {}, github: {} } }).mcpServers).toEqual({ github: {} });
  });

  describe('on disk', () => {
    let home;
    const env = () => ({ platform: 'linux', home });
    const file = () => inst.configLocation('claude', env()).file;
    beforeAll(() => { home = mkdtempSync(path.join(os.tmpdir(), 'qm-home-')); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    it('reports an app that has never run as absent', () => {
      const s = inst.status('claude', env(), entry);
      expect(s.appPresent).toBe(false);
      expect(s.installed).toBe(false);
    });

    it('installs into an existing file, keeps a one-time backup, and is idempotent', () => {
      mkdirSync(path.dirname(file()), { recursive: true });
      writeFileSync(file(), JSON.stringify({ mcpServers: { other: { command: 'o' } }, theme: 'dark' }));
      expect(inst.install('claude', env(), entry).changed).toBe(true);
      const cfg = JSON.parse(readFileSync(file(), 'utf8'));
      expect(cfg.theme).toBe('dark');
      expect(cfg.mcpServers.other).toEqual({ command: 'o' });
      expect(cfg.mcpServers.QuickMind).toEqual(entry);
      expect(JSON.parse(readFileSync(file() + '.quickmind-backup', 'utf8')).mcpServers.QuickMind).toBeUndefined();
      expect(inst.install('claude', env(), entry).changed).toBe(false);
      const s = inst.status('claude', env(), entry);
      expect([s.appPresent, s.installed, s.current]).toEqual([true, true, true]);
      expect(inst.status('claude', env(), { ...entry, command: '/old/QuickMind' }).current).toBe(false);
    });

    it('an install from an older build (lowercase key) is installed but not current, so boot repairs it', () => {
      const cfg = JSON.parse(readFileSync(file(), 'utf8'));
      writeFileSync(file(), JSON.stringify({ ...cfg, mcpServers: { other: { command: 'o' }, quickmind: entry } }));
      const s = inst.status('claude', env(), entry);
      expect([s.installed, s.current]).toEqual([true, false]);
      expect(inst.install('claude', env(), entry).changed).toBe(true);
      expect(Object.keys(JSON.parse(readFileSync(file(), 'utf8')).mcpServers).sort()).toEqual(['QuickMind', 'other']);
    });

    it('uninstalls just our entry', () => {
      expect(inst.uninstall('claude', env()).changed).toBe(true);
      const cfg = JSON.parse(readFileSync(file(), 'utf8'));
      expect(cfg.mcpServers).toEqual({ other: { command: 'o' } });
      expect(inst.uninstall('claude', env()).changed).toBe(false);
    });

    it('never overwrites a file it cannot parse', () => {
      writeFileSync(file(), '{ "mcpServers": { oops');
      expect(() => inst.install('claude', env(), entry)).toThrow(/isn.t valid JSON/);
      expect(readFileSync(file(), 'utf8')).toBe('{ "mcpServers": { oops');
      expect(inst.status('claude', env(), entry).error).toBe('unreadable');
    });
  });
});

describe('the process Claude launches', () => {
  it('speaks MCP on stdout and says QuickMind is not running when there is no bridge', async () => {
    const child = spawn(process.execPath, [path.resolve(D, 'mcp', 'quickmind-mcp.js')], { env: { ...process.env, QM_BRIDGE_FILE: path.join(os.tmpdir(), 'qm-no-such-bridge.json') } });
    const lines = [];
    let buf = '';
    child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_notes', arguments: {} } });
    await new Promise((r) => { const t = setInterval(() => { if (lines.length >= 2) { clearInterval(t); r(); } }, 20); setTimeout(() => { clearInterval(t); r(); }, 4000); });
    child.kill();
    expect(lines.map(l => l.id)).toEqual([1, 2]);   // nothing but responses on stdout
    expect(lines[1].result.isError).toBe(true);
    expect(lines[1].result.content[0].text).toMatch(/QuickMind isn.t running/);
  });
});

describe('when the bridge file lies', () => {
  const runOnce = (bridgeFile) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.resolve(D, 'mcp', 'quickmind-mcp.js')], { env: { ...process.env, QM_BRIDGE_FILE: bridgeFile } });
    let buf = '', err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) { child.kill(); resolve({ msg: JSON.parse(buf.slice(0, i)), err }); }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_notes', arguments: {} } }) + '\n');
    setTimeout(() => { child.kill(); resolve({ msg: null, err }); }, 5000);
  });

  it('a file left by a crashed QuickMind reads as "not running", not a request to a stranger', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-stale-'));
    const f = path.join(dir, 'ai-apps-bridge.json');
    writeFileSync(f, JSON.stringify({ port: 9, token: 'a'.repeat(64), pid: 2147483646 }));
    const { msg, err } = await runOnce(f);
    rmSync(dir, { recursive: true, force: true });
    expect(msg.result.content[0].text).toMatch(/QuickMind isn.t running/);
    expect(err).toMatch(/stale/);
  });

  it('a port answering with something that is not our bridge is reported with what it said', async () => {
    const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>someone else</html>'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-wrong-'));
    const f = path.join(dir, 'ai-apps-bridge.json');
    writeFileSync(f, JSON.stringify({ port: srv.address().port, token: 'a'.repeat(64), pid: process.pid }));
    const { msg } = await runOnce(f);
    srv.close(); rmSync(dir, { recursive: true, force: true });
    expect(msg.result.isError).toBe(true);
    expect(msg.result.content[0].text).toContain('HTTP 200: <html>someone else</html>');
  });

  it('stopping never deletes a file another running copy wrote since', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-shared-'));
    await bridge.start({ userDataDir: dir, getCategories: () => [], apiGet: async () => ({}) });
    const f = bridge.bridgeFilePath(dir);
    writeFileSync(f, JSON.stringify({ port: 1, token: 'b'.repeat(64), pid: process.pid }));   // the other copy
    bridge.stop();
    expect(existsSync(f)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('wiring', () => {
  const IPC = read('ipc', 'aiApps.js');
  const UI = read('src', 'overlay', 'ai-apps.js');
  const PKG = JSON.parse(read('package.json'));

  it('the plan is checked before anything is opened or copied, and an unreadable plan is Free', () => {
    const h = IPC.slice(IPC.indexOf("ipcMain.handle('ai-apps:open'"), IPC.indexOf("ipcMain.handle('ai-apps:copy-url'"));
    expect(h.indexOf('await _access(api)')).toBeGreaterThan(-1);
    expect(h.indexOf('await _access(api)')).toBeLessThan(h.indexOf('clipboard.writeText('));
    expect(h.indexOf('await _access(api)')).toBeLessThan(h.indexOf('shell.openExternal('));
    expect(h).toMatch(/if \(!access\.allowed\) \{/);
    const fn = IPC.slice(IPC.indexOf('async function _access'), IPC.indexOf('function retireLocalEntries'));
    expect(fn).toMatch(/catch \{ return accessFrom\(null\); \}/);
  });

  it('only the plan itself ever reads as "upgrade" \u2014 never our own failure', () => {
    const { accessFrom } = tools;
    expect(accessFrom({ plan: 'pro', aiApps: true })).toEqual({ allowed: true, reason: 'ok', plan: 'pro' });
    expect(accessFrom({ plan: 'free', aiApps: false })).toMatchObject({ allowed: false, reason: 'plan' });
    // The reported bug: a Pro account against a server deployed before the
    // flag existed was told to upgrade.
    expect(accessFrom({ plan: 'pro' })).toMatchObject({ allowed: false, reason: 'server' });
    expect(accessFrom({ plan: 'MAX' })).toMatchObject({ allowed: false, reason: 'server' });
    expect(accessFrom({ plan: 'free' })).toMatchObject({ allowed: false, reason: 'plan' });
    expect(accessFrom(null)).toMatchObject({ allowed: false, reason: 'unverified' });
    for (const s of [{ plan: 'pro' }, null, {}, { plan: 'pro', aiApps: 'yes' }]) expect(accessFrom(s).allowed).toBe(false);
  });

  it('the lock asks to upgrade only for the plan reason, and never offers an Add', () => {
    const lock = UI.slice(UI.indexOf('const LOCK = {'), UI.indexOf('let _state ='));
    expect(lock).toMatch(/plan:\s+\{[^}]*btn: 'Upgrade'/);
    expect(lock).toMatch(/server:\s+\{[^}]*btn: 'Try again'/);
    expect(lock).toMatch(/unverified:\s+\{[^}]*btn: 'Try again'/);
    const locked = UI.slice(UI.indexOf('if (!_state.allowed) {'), UI.indexOf('const claimed = new Set();'));
    expect(locked).toContain("switchView('subscription')");
    expect(locked).not.toContain('data-ai-open');
  });

  it('the section is on Settings \u2192 Connect, above MCP Servers whichever loads first', () => {
    const S = read('src', 'overlay', 'settings.js');
    expect(S).toContain("import { loadAiApps } from './ai-apps.js';");
    expect(S).toMatch(/loadMcpServersTab\(\);\s*loadAiApps\(\);/);
    expect(S).toContain("const anchor = $('aiAppsSection') || list;");
  });

  it('main registers it; the renderer can reach exactly these channels', () => {
    expect(read('main.js')).toContain("require('./ipc/aiApps').register({ api: require(path.join(serverPath, 'apiClient')) })");
    const P = read('preload.js');
    for (const ch of ['ai-apps:status', 'ai-apps:open', 'ai-apps:copy-url', 'ai-apps:web-grants', 'ai-apps:web-revoke']) expect(P).toContain(`'${ch}'`);
    for (const gone of ['ai-apps:install', 'ai-apps:uninstall', 'ai-apps:set-categories']) expect(P).not.toContain(`'${gone}'`);
  });

  it('the launched script writes nothing but protocol to stdout', () => {
    const S = read('mcp', 'quickmind-mcp.js');
    expect(S).not.toMatch(/console\.log/);
    expect((S.match(/process\.stdout\.write/g) || []).length).toBe(1);
    expect(PKG.build.files).toContain('mcp/**/*.js');
  });

  it('the API client can only GET the ai-apps routes through this door', () => {
    // The ROOT copy: dev runs load ../server, and stage-server.js copies it
    // over desktop/server at build time — an edit made only to the desktop
    // copy is erased by the next build (it was, once, for this very function).
    const A = read('..', 'server', 'apiClient.js');
    expect(A).toMatch(/^\s*aiAppsGet,$/m);
    const fn = A.slice(A.indexOf('async function aiAppsGet'), A.indexOf('async function listConnectorGrants'));
    expect(fn).toContain("pathname.startsWith('/api/ai-apps/')");
    expect(fn).toContain("request('GET', pathname");
  });
});

describe('one button per app, all to the hosted connector (ADR 0015)', () => {
  const UI = read('src', 'overlay', 'ai-apps.js');
  const IPC = read('ipc', 'aiApps.js');
  const API = read('..', 'server', 'apiClient.js');
  const links = require_(path.resolve(D, 'lib', 'aiAppsLinks.js'));
  const base = 'https://api.tryquickmind.com';

  it('every app points at the same connector address', () => {
    expect(links.connectorUrl(base + '/')).toBe('https://api.tryquickmind.com/mcp');
    for (const id of ['claude', 'chatgpt', 'gemini']) expect(links.appLink(id, base).url, id).toBe('https://api.tryquickmind.com/mcp');
    expect(links.appLink('evil', base)).toBe(null);
    // Cursor is deliberately not offered.
    expect(links.appLink('cursor', base)).toBe(null);
  });

  it('Claude opens QuickMind\'s page in the Connectors Directory (approved 2026-09-25), never the custom-connector dialog', () => {
    // The directory page has the logo, the description and a Connect button,
    // and no "suggested by an external link" warning. The custom-connector
    // install link (customize/connectors?modal=add-custom-connector) always
    // shows that warning; the earlier community form (settings/connectors +
    // mcpName/mcpServerUrl) lands on a "Connectors have moved" page.
    const c = links.appLink('claude', base);
    expect(c.link).toBe('https://claude.ai/directory/connectors/quickmind');
    expect(links.CLAUDE_DIRECTORY_URL).toBe(c.link);
    expect(c.link).not.toMatch(/add-custom-connector|settings\/connectors|mcpName|mcpServerUrl/);
    expect(c.copy).toBe(false);   // the page's Connect button does it — nothing to paste
    expect(c.steps).toMatch(/click Connect/);
  });

  it('ChatGPT and Gemini have no install link: copy the address, open the app, show the exact clicks', () => {
    for (const id of ['chatgpt', 'gemini']) {
      const l = links.appLink(id, base);
      expect(new URL(l.link).protocol, id).toBe('https:');
      expect(l.copy, id).toBe(true);
      expect(l.steps, id).toMatch(/Address copied/);
    }
    expect(links.appLink('chatgpt', base).steps).toMatch(/Developer mode/);
    expect(links.appLink('gemini', base).steps).toMatch(/Connected Apps/);
  });

  it('the renderer names an app; main builds the URL', () => {
    expect(read('preload.js')).toContain("aiAppsOpen:          (target)     => ipcRenderer.invoke('ai-apps:open', { target })");
    const h = IPC.slice(IPC.indexOf("ipcMain.handle('ai-apps:open'"), IPC.indexOf("ipcMain.handle('ai-apps:copy-url'"));
    expect(h).toContain('links.appLink(target, _apiBase())');
    expect(h).toContain('shell.openExternal(l.link)');
  });

  it('three cards, each one button; a connected app shows Connected and Disconnect instead', () => {
    for (const id of ['claude', 'chatgpt', 'gemini']) expect(UI).toContain(`id: '${id}'`);
    expect(UI).not.toMatch(/id: 'cursor'|Cursor/);
    expect(UI).toContain('`<button class="qm-btn-connect" data-ai-open="${app.id}">Add to ${app.name}</button>`');
    expect(UI).toContain("const mine = _grants.filter((g) => app.match.test(g.client_name || ''));");
    // Disconnect ends ALL of that app's connections, not just the first.
    expect(UI).toContain("data-grant-revoke=\"${_esc(mine.map((g) => g.id).join(','))}\"");
    expect(UI).toContain("for (const id of String(btn.dataset.grantRevoke || '').split(',').filter(Boolean))");
  });

  it('connections from any other app are still listed, and can be ended', () => {
    const others = UI.slice(UI.indexOf('const others = _grants.filter'), UI.indexOf('const other = _head'));
    expect(others).toContain('!claimed.has(g.id)');
    expect(others).toContain('data-grant-revoke');
  });

  it('"All other apps": the three steps, with the address to copy', () => {
    const o = UI.slice(UI.indexOf("const other = _head('All other apps')"), UI.indexOf('el.innerHTML = intro + cards'));
    expect(o).toContain('Copy your connection URL');
    expect(o).toContain('Add it to your AI app as a custom connector or MCP server');
    expect(o).toContain('Approve access in your browser');
    expect(o).toContain('id="aiAppsCopyUrl"');
    expect(UI).toContain('window.electronAPI.aiAppsCopyUrl()');
  });

  it('no more local install — and the old "Local dev" entry is removed at launch', () => {
    expect(UI).not.toMatch(/aiAppsInstall|aiAppsUninstall|aiAppsSetCategories|qm-toggle/);
    expect(IPC).toMatch(/function register\(\{ api \}\) \{\s*try \{\s*const removed = retireLocalEntries\(_env\(\)\);/);
    expect(IPC).not.toMatch(/installer\.install\(|bridge\.start\(/);
  });

  it('grants come from the ROOT apiClient, and only when allowed', () => {
    expect(API).toMatch(/^\s*listConnectorGrants, revokeConnectorGrant,/m);
    const load = UI.slice(UI.indexOf('export async function loadAiApps'), UI.indexOf('let _focusTimer'));
    expect(load).toMatch(/if \(_state\.allowed\) \{[\s\S]*aiAppsWebGrants\(\)/);
  });

  it('the bridge relays the server\u2019s finished text, formatting only for an older server', () => {
    const B = read('lib', 'aiAppsBridge.js');
    expect(B).toContain("return { text: data && typeof data.text === 'string' ? data.text : formatResult(name, data) };");
  });
});

describe('retiring the local connector', () => {
  let home;
  const env = () => ({ platform: 'linux', home });
  beforeAll(() => { home = mkdtempSync(path.join(os.tmpdir(), 'qm-retire-')); });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it('removes only the entry the local connector wrote \u2014 never Cursor\u2019s hosted install or anything else', () => {
    const local = { command: '/Apps/QuickMind', args: ['/x/quickmind-mcp.js'], env: { ELECTRON_RUN_AS_NODE: '1', QM_BRIDGE_FILE: '/u/b.json' } };
    const claudeFile = inst.configLocation('claude', env()).file;
    mkdirSync(path.dirname(claudeFile), { recursive: true });
    writeFileSync(claudeFile, JSON.stringify({ mcpServers: { QuickMind: local, quickmind: local, github: { command: 'gh' } }, theme: 'dark' }));
    const cursorFile = inst.configLocation('cursor', env()).file;
    mkdirSync(path.dirname(cursorFile), { recursive: true });
    writeFileSync(cursorFile, JSON.stringify({ mcpServers: { QuickMind: { url: 'https://api.tryquickmind.com/mcp' } } }));

    expect(inst.uninstallLocal('claude', env()).changed).toBe(true);
    expect(JSON.parse(readFileSync(claudeFile, 'utf8'))).toEqual({ mcpServers: { github: { command: 'gh' } }, theme: 'dark' });
    expect(inst.uninstallLocal('cursor', env()).changed).toBe(false);
    expect(JSON.parse(readFileSync(cursorFile, 'utf8')).mcpServers.QuickMind.url).toBe('https://api.tryquickmind.com/mcp');
    expect(inst.isLocalEntry(local)).toBe(true);
    expect(inst.isLocalEntry({ url: 'x' })).toBe(false);
  });

  it('a file it cannot parse is left alone, quietly', () => {
    const f = inst.configLocation('claude', env()).file;
    writeFileSync(f, '{ broken');
    expect(inst.uninstallLocal('claude', env()).changed).toBe(false);
    expect(readFileSync(f, 'utf8')).toBe('{ broken');
  });
});
