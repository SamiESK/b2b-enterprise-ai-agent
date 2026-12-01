import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ADR 0022 — where the user's own AI key is (and is not) used, pinned at the
// source. The routes need a live DB and auth to run, so like the other route
// tests these assert the wiring itself; the behaviour behind it is exercised in
// byok-auth-context, byok-openrouter, byok-key-rules and byok-key-check.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(SERVER, f), 'utf8');

// The handler for one route, from its registration to the next one.
function handler(src, method, route) {
  const at = src.indexOf(`router.${method}('${route}'`);
  expect(at, `${method.toUpperCase()} ${route}`).toBeGreaterThanOrEqual(0);
  const next = src.slice(at + 1).search(/\nrouter\.(get|post|put|patch|delete)\(/);
  return next < 0 ? src.slice(at) : src.slice(at, at + 1 + next);
}

function serverFiles() {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '__tests__') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) out.push(p);
    }
  };
  walk(SERVER);
  return out;
}

describe('the AI work the user chose runs on their key', () => {
  const ON_USER_KEY = {
    'routes/ai.js': ['/command', '/quickdot', '/chat'],
    'routes/meetings.js': ['/live-notes', '/:id/resummarize', '/:id/keep'],
    'routes/memory.js': ['/extract-from-import'],
  };
  const ACTIVITY_TRACKED = { 'routes/ai.js': ['/command', '/quickdot', '/chat'], 'routes/meetings.js': ['/:id/resummarize'] };
  for (const [file, routes] of Object.entries(ON_USER_KEY)) {
    for (const route of routes) {
      it(`${file} POST ${route} resolves whose key pays before its handler runs`, () => {
        // A company's activity console records a person's request first (ADR
        // 0037 addendum 2026-11-06, phase 3), so a refusal of the key is
        // recorded too. Live notes, Keep and memory import are not a person's
        // request of the AI (one meeting makes dozens of live-notes calls).
        if ((ACTIVITY_TRACKED[file] || []).includes(route)) {
          expect(read(file)).toMatch(new RegExp(`router\\.post\\('${route.replace(/[/:]/g, (c) => `\\${c}`)}', activity\\.track\\('[a-z_]+'\\), withLlmAuth, async \\(req, res`));
        } else {
          expect(read(file)).toContain(`router.post('${route}', withLlmAuth, async (req, res`);
        }
      });
    }
  }

  it('saving a meeting is never blocked by the key: only its AI calls fail, and the save says why', () => {
    const src = read('routes/meetings.js');
    expect(src).toContain("router.post('/summarize', activity.track('meeting'), withLlmAuthOrRefusal, async (req, res) => {");
    const h = handler(src, 'post', '/summarize');
    expect(h).toContain('byokCode: _summaryByokCode');
    expect(h).toContain('summary_error_code: _summaryByokCode');
    // The notes and the polish are each wrapped so their failure cannot skip the INSERT.
    expect(src).toMatch(/catch \(sumErr\) \{[\s\S]{0,200}if \(sumErr && sumErr\.byok\) byokCode = sumErr\.code;/);
    expect(h.indexOf('polishTranscript(segments')).toBeLessThan(h.indexOf("} catch (e) { logger.warn('meeting', `polish skipped"));
  });

  it('the history list retitles old conversations on the user\'s key, or not at all', () => {
    const src = read('routes/conversations.js');
    expect(src).toMatch(/llmAuthFor\(req\.user\.sub\)\s*\.then\(\(auth\) => auth && runWithLlmAuth\(auth, \(\) => _generateStaleTitles\(stale\)\)\)/);
    expect(src).not.toMatch(/^\s*_generateStaleTitles\(stale\)/m);
  });
});

describe('dictation and voice stay on QuickMind (Deepgram), as do the daily brief and usage', () => {
  it('ai.js: no key lookup on transcription, voice or usage', () => {
    const src = read('routes/ai.js');
    for (const [method, route] of [['post', '/transcribe'], ['post', '/tts'], ['post', '/log-dictation'], ['post', '/dictation-warm'], ['get', '/usage']]) {
      expect(src).toContain(`router.${method}('${route}', `);
      expect(src).not.toContain(`router.${method}('${route}', withLlmAuth`);
    }
  });

  it('the Deepgram token and the daily brief never look at the user\'s AI key', () => {
    for (const f of ['routes/deepgram.js', 'routes/dailyBrief.js']) expect(read(f)).not.toMatch(/withLlmAuth|llmAuthFor|runWithLlmAuth/);
  });
});

describe('one place decides which key a request sends', () => {
  it('only llmAuth.js reads QuickMind\'s OpenRouter key from the environment', () => {
    const readers = serverFiles()
      .filter((p) => /process\.env(\.OPENROUTER_API_KEY|\[\s*['"]OPENROUTER_API_KEY)/.test(fs.readFileSync(p, 'utf8')))
      .map((p) => path.relative(SERVER, p));
    expect(readers).toEqual(['llmAuth.js']);
  });

  it('the clients that call OpenRouter take the key from the request\'s context at call time', () => {
    const client = read('openrouterClient.js');
    expect(client).not.toContain('getApiKey');
    expect(client.match(/const apiKey = openRouterKey\(auth\);/g)).toHaveLength(3);
    // The tool loop sends a direct key's round to its own provider BEFORE it
    // would ask for an OpenRouter key.
    const loop = read('integrations/toolLoop.js');
    const fn = loop.slice(loop.indexOf('async function _toolCompletion('));
    expect(fn).toMatch(/const \{ auth, direct \} = routeFor\(currentLlmAuth\(\), model\);\s*if \(direct\) \{\s*return require\('\.\.\/llmGateway'\)\.llmToolCompletion\(/);
    expect(fn.indexOf('directProvider(auth)')).toBeLessThan(fn.indexOf('openRouterKey(auth)'));
  });

  it('answers and background work go through the gateway, which picks OpenRouter or the user\'s own provider', () => {
    expect(read('aiServices.js')).toContain("const { llmStream, llmStreamWithHistory, effectiveModelId } = require('./llmGateway');");
    expect(read('llmClient.js')).toContain("const { llmCompletion, llmCompletionWithMessages, effectiveModelId } = require('./llmGateway');");
    // Nothing else reaches OpenRouter's client for answers (index.js only warms its connection).
    const users = serverFiles()
      .filter((p) => /require\(['"]\.{1,2}\/openrouterClient['"]\)/.test(fs.readFileSync(p, 'utf8')))
      .map((p) => path.relative(SERVER, p)).sort();
    expect(users).toEqual(['index.js', 'llmGateway.js']);
  });

  it('a direct key goes only to its provider\'s fixed host, never to an address from the environment', () => {
    const ant = read('llmProviders/anthropic.js');
    expect(ant).toContain("const BASE_URL = 'https://api.anthropic.com';");
    expect(ant).toMatch(/new Anthropic\(\{\s*apiKey: providerKey\(auth, 'anthropic'\),\s*authToken: null,\s*baseURL: BASE_URL,/);
    expect(read('llmKeyCheck.js')).toMatch(/authToken: null, baseURL: 'https:\/\/api\.anthropic\.com'/);
    const oai = read('llmProviders/openai.js');
    expect(oai).toContain("const API = 'https://api.openai.com/v1';");
    expect(oai).toMatch(/fetch\(API \+ path,/);
    for (const f of ['llmProviders/anthropic.js', 'llmProviders/openai.js', 'llmProviders/anthropicFormat.js', 'llmProviders/openaiFormat.js', 'llmGateway.js']) {
      expect(read(f), f).not.toMatch(/process\.env/);
    }
    // Only these two construct the Anthropic SDK.
    const sdkUsers = serverFiles().filter((p) => /new Anthropic\(/.test(fs.readFileSync(p, 'utf8'))).map((p) => path.relative(SERVER, p)).sort();
    expect(sdkUsers).toEqual(['llmKeyCheck.js', 'llmProviders/anthropic.js']);
  });

  it('a key is bound with run(), never enterWith() (which would leak into the next request on a reused socket)', () => {
    const src = read('llmAuth.js').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    expect(src).not.toContain('enterWith');
    expect(src).toContain('_ctx.run(auth, next)');
  });

  it('a user-paid request never falls back to another model on their account', () => {
    const client = read('openrouterClient.js');
    expect(client).toMatch(/res\.status === 404 && model !== FALLBACK_MODEL && !paidByUser\(auth\)/);
    const llm = read('llmClient.js');
    expect(llm.match(/if \(!_isOverload\(err\) \|\| fallback === primary \|\| paidByUser\(\)\) throw err;/g)).toHaveLength(2);
  });
});

describe('/api/ai-keys: a key goes in once and never comes back out', () => {
  const src = read('routes/aiKeys.js');

  it('the pasted key is lifted off the request before anything can fail and log it', () => {
    const put = handler(src, 'put', '/:provider');
    const lifted = put.indexOf('delete req.body.apiKey');
    expect(lifted).toBeGreaterThan(0);
    expect(lifted).toBeLessThan(put.indexOf('try {'));
  });

  it('every check with a provider is rate-limited first', () => {
    for (const [method, route] of [['put', '/:provider'], ['post', '/:provider/check']]) {
      const h = handler(src, method, route);
      expect(h.indexOf("hit('aikeycheck'")).toBeGreaterThan(0);
      expect(h.indexOf("hit('aikeycheck'")).toBeLessThan(h.indexOf('checkKey('));
    }
  });

  it('no response carries the key: every success answers with the snapshot of public fields', () => {
    expect(src).not.toMatch(/json\([^)]*apiKey/);
    expect(src).not.toMatch(/key_enc/);
    const store = read('llmKeys.js');
    const cols = (store.match(/const PUBLIC_COLS = '([^']+)'/) || [])[1];
    expect(cols).toBeTruthy();
    expect(cols).not.toMatch(/key_enc/);
    expect(store).toMatch(/SELECT \$\{PUBLIC_COLS\} FROM user_llm_keys/);
  });

  it('is mounted behind the API rate limiter', () => {
    expect(read('index.js')).toMatch(/app\.use\('\/api\/ai-keys',\s*apiLimiter,\s*aiKeysRouter\);/);
  });
});

describe('server-wide', () => {
  const index = read('index.js');

  it('the error handler answers a user-key problem with 409 and its code, before the generic path', () => {
    const h = index.slice(index.indexOf('// ── Global error handler'));
    const byok = h.indexOf('if (err && err.byok)');
    expect(byok).toBeGreaterThan(0);
    expect(byok).toBeLessThan(h.indexOf('const status = err.status'));
    expect(h.slice(byok, byok + 300)).toContain('res.status(409).json({ error: err.message, code: err.code })');
  });

  it('error reports leave without request bodies or credentials', () => {
    expect(index).toMatch(/beforeSend:\s*scrubSentryEvent,/);
    expect(index).toMatch(/beforeSendTransaction:\s*scrubSentryEvent,/);
  });

  it('the table holds ciphertext, at most one key switched on per user, and row-level security', () => {
    const m = read('migrations.js');
    expect(m).toContain('CREATE TABLE IF NOT EXISTS user_llm_keys');
    expect(m).toMatch(/key_enc\s+TEXT NOT NULL/);
    expect(m).not.toMatch(/user_llm_keys[\s\S]{0,600}\bapi_key\b/);
    expect(m).toContain('CREATE UNIQUE INDEX IF NOT EXISTS idx_user_llm_keys_one_active ON user_llm_keys(user_id) WHERE active');
    expect(m).toContain('ALTER TABLE user_llm_keys ENABLE ROW LEVEL SECURITY');
  });
});
