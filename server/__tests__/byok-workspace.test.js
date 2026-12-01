import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const R = require('../llmKeyRules');
const { checkAnthropic, checkKey } = require('../llmKeyCheck');
const A = require('../llmAuth');

// ADR 0022 — an Anthropic key made outside any workspace must name one on
// every request (the anthropic-workspace-id header). QuickMind stores the
// workspace ID beside the key and sends it on the key check and on every
// request the key pays for.

const KEY = 'sk-ant-api03-' + 'k'.repeat(40);
const WS = 'wrkspc_01JwQvzr7rXLA5AGx3HKfFUJ';

function fakeFetch(status, body, seen = []) {
  return async (url, init = {}) => {
    seen.push({ url: String(url), headers: new Headers(init.headers || {}) });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
}
const ok = { data: [{ id: 'claude-x', type: 'model', display_name: 'X', created_at: '2026-01-01T00:00:00Z' }], has_more: false, first_id: 'claude-x', last_id: 'claude-x' };

describe('the workspace ID itself', () => {
  it('is trimmed, and empty is none', () => {
    expect(R.cleanWorkspaceId(`  ${WS}\n`)).toBe(WS);
    expect(R.cleanWorkspaceId('   ')).toBeNull();
    expect(R.cleanWorkspaceId(undefined)).toBeNull();
    expect(R.cleanWorkspaceId(42)).toBeNull();
  });

  it('only Anthropic takes one, and it has to look like one', () => {
    expect(R.workspaceProblem('anthropic', null)).toBeNull();
    expect(R.workspaceProblem('anthropic', WS)).toBeNull();
    expect(R.workspaceProblem('openai', WS)).toBe('workspace_not_supported');
    expect(R.workspaceProblem('openrouter', WS)).toBe('workspace_not_supported');
    for (const bad of ['wrkspc_', 'workspace-1', 'wrkspc_has space', 'wrkspc_01J•••', `wrkspc_${'a'.repeat(65)}`]) {
      expect(R.workspaceProblem('anthropic', bad), bad).toBe('workspace_malformed');
    }
  });

  it('is shown with the key (it is not a secret); the key never is', () => {
    const pub = R.publicKey({ provider: 'anthropic', key_hint: '…k123', key_enc: 'x:y:z', status: 'ok', active: true, workspace_id: WS });
    expect(pub.workspaceId).toBe(WS);
    expect(JSON.stringify(pub)).not.toContain('x:y:z');
  });
});

describe('the key check sends it', () => {
  it('as anthropic-workspace-id, beside the key', async () => {
    const seen = [];
    expect(await checkAnthropic(KEY, { workspaceId: WS, fetch: fakeFetch(200, ok, seen) })).toEqual({ outcome: 'ok' });
    expect(seen[0].headers.get('anthropic-workspace-id')).toBe(WS);
    expect(seen[0].headers.get('x-api-key')).toBe(KEY);
  });

  it('and never when there is none', async () => {
    const seen = [];
    await checkAnthropic(KEY, { fetch: fakeFetch(200, ok, seen) });
    expect(seen[0].headers.get('anthropic-workspace-id')).toBeNull();
  });

  it('checkKey passes it through', async () => {
    const seen = [];
    await checkKey('anthropic', KEY, { workspaceId: WS, fetch: fakeFetch(200, ok, seen) });
    expect(seen[0].headers.get('anthropic-workspace-id')).toBe(WS);
  });

  it('a workspace Anthropic refuses is about the workspace, not the key', async () => {
    const refused = { type: 'error', error: { type: 'permission_error', message: 'This API key does not have access to the requested workspace.' } };
    expect(await checkAnthropic(KEY, { workspaceId: WS, fetch: fakeFetch(403, refused) })).toEqual({ outcome: 'workspace_rejected' });
    // Without a workspace, the same 403 is the key's: rejected.
    expect(await checkAnthropic(KEY, { fetch: fakeFetch(403, refused) })).toEqual({ outcome: 'invalid' });
    // With a workspace, a 401 that says nothing about it is still the key's.
    const badKey = { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } };
    expect(await checkAnthropic(KEY, { workspaceId: WS, fetch: fakeFetch(401, badKey) })).toEqual({ outcome: 'invalid' });
  });
});

describe('every request on the key sends it', () => {
  it('the request context carries it, and it is not hidden like the key', () => {
    const auth = A.userAuth({ userId: 'u1', provider: 'anthropic', status: 'ok', apiKey: KEY, workspaceId: WS });
    expect(auth.workspaceId).toBe(WS);
    expect(JSON.stringify(auth)).toContain(WS);
    expect(JSON.stringify(auth)).not.toContain(KEY);
    expect(A.userAuth({ userId: 'u1', provider: 'anthropic', apiKey: KEY }).workspaceId).toBeNull();
  });

  it('the Anthropic adapter adds the header when the context has one', () => {
    expect(read('llmProviders/anthropic.js')).toContain("...(auth.workspaceId ? { defaultHeaders: { 'anthropic-workspace-id': auth.workspaceId } } : {}),");
  });
});

describe('stored with the key', () => {
  it('a column of its own, in the clear', () => {
    expect(read('migrations.js')).toContain('`ALTER TABLE user_llm_keys ADD COLUMN IF NOT EXISTS workspace_id TEXT`');
  });

  it('saved with the key it was checked with, read back for a re-check and for every request', () => {
    const s = read('llmKeys.js');
    expect(s).toMatch(/async function saveKey\(userId, provider, apiKey, status, \{ workspaceId = null \} = \{\}\)/);
    expect(s).toContain('workspace_id = EXCLUDED.workspace_id');
    expect(s).toContain("return { apiKey: key, workspaceId: rows[0].workspace_id || null };");
    expect(s).toMatch(/SELECT u\.id AS user_id, u\.plan, cm\.company_id, cm\.role AS company_role,\s+k\.provider, k\.key_enc, k\.status, k\.workspace_id,\s+ck\.keys AS company_keys,/);
    // a company's keys, each with its own workspace (one per provider since 2026-11-06)
    expect(s).toContain("json_build_object('provider', provider, 'key_enc', key_enc, 'status', status, 'workspace_id', workspace_id)");
  });
});

describe('/api/ai-keys takes it', () => {
  const src = read('routes/aiKeys.js');

  it('PUT validates it before any call to Anthropic, checks with it and saves it', () => {
    const put = src.slice(src.indexOf("router.put('/:provider'"), src.indexOf("router.post('/:provider/check'"));
    expect(put).toContain('const workspaceId = R.cleanWorkspaceId(req.body && req.body.workspaceId);');
    expect(put.indexOf('R.workspaceProblem(provider, workspaceId)')).toBeLessThan(put.indexOf('checkKey('));
    expect(put).toContain('await checkKey(provider, apiKey, { workspaceId });');
    expect(put).toContain("{ workspaceId });");
  });

  it('a re-check uses the stored one', () => {
    expect(src).toContain('await checkKey(provider, stored.apiKey, { workspaceId: stored.workspaceId });');
  });

  it('every workspace outcome has a sentence that says what to do', () => {
    for (const code of ['key_needs_workspace', 'workspace_malformed', 'workspace_not_supported', 'workspace_rejected']) {
      expect(src, code).toMatch(new RegExp(`${code}: '`));
    }
    expect(src.match(/if \(outcome === 'workspace_rejected'\) return sendError\(res, 400, 'workspace_rejected', provider\);/g)).toHaveLength(2);
  });
});

describe('the desktop sends it', () => {
  it('server/apiClient.js puts it in the body only when there is one', () => {
    const c = read('apiClient.js');
    expect(c).toContain('async function saveAiKey(provider, apiKey, workspaceId) {');
    expect(c).toContain('const body = workspaceId ? { apiKey, workspaceId } : { apiKey };');
  });
});
