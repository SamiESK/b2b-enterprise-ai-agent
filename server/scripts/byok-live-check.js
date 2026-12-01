#!/usr/bin/env node
'use strict';

/**
 * byok-live-check.js — run the own-key paths (ADR 0022) against the real
 * providers, through the same code the API runs: the key check, the gateway,
 * each provider's adapter and the error mapping. No database, no server.
 *
 *   BYOK_OPENROUTER_KEY=… BYOK_ANTHROPIC_KEY=… BYOK_OPENAI_KEY=… \
 *     node server/scripts/byok-live-check.js [--only anthropic,openai] [--no-web] [--skip-negative]
 *
 * Give any subset of keys. For each provider with a key it checks:
 *   check     the key passes the save-time check
 *   fast / smart / top   one tiny answer per model tier, with usage reported
 *   history   a two-turn conversation
 *   web       a question answered with the provider's web search, with sources
 *   tools     one tool-loop round returns a tool call (Anthropic, OpenAI)
 *   stop      an answer the reader stops stops promptly
 * And for every provider, with a made-up key (no key needed):
 *   bad-key check   the save-time check says "invalid"
 *   bad-key answer  an answer fails with byok_invalid_key, nothing else
 *
 * Each run costs a few cents on the keys given. Keys are read from the
 * environment only, never printed (only their last four characters), and
 * never written anywhere. Exit code 1 if any check failed.
 */

const { userAuth, runWithLlmAuth } = require('../llmAuth');
const { checkKey } = require('../llmKeyCheck');
const R = require('../llmKeyRules');
const G = require('../llmGateway');
const { directModel, TARGETS } = require('../llmModels');
const { OPENROUTER } = require('../config');

const PROVIDERS = ['openrouter', 'anthropic', 'openai'];
const ENV = { openrouter: 'BYOK_OPENROUTER_KEY', anthropic: 'BYOK_ANTHROPIC_KEY', openai: 'BYOK_OPENAI_KEY' };
// Shaped like each provider's keys, so a format check cannot short-circuit
// the round trip. Not real keys.
const BAD_KEY = {
  openrouter: `sk-or-v1-${'0'.repeat(64)}`,
  anthropic: `sk-ant-api03-${'x'.repeat(86)}AA`,
  openai: `sk-proj-${'x'.repeat(100)}`,
};
// One routed model per tier, by its OpenRouter id (what QuickMind routes by).
const TIER_MODEL = { fast: OPENROUTER.models['claude-haiku'], smart: OPENROUTER.models['claude-sonnet'], top: OPENROUTER.models['claude-opus'] };

const args = process.argv.slice(2);
const only = (() => { const i = args.indexOf('--only'); return i >= 0 ? String(args[i + 1] || '').split(',').filter(Boolean) : PROVIDERS; })();
const NO_WEB = args.includes('--no-web');
const SKIP_NEG = args.includes('--skip-negative');

const results = [];
function record(provider, name, ok, detail) {
  results.push({ provider, name, ok });
  console.log(`${ok === null ? 'SKIP' : ok ? 'PASS' : 'FAIL'}  ${provider.padEnd(10)} ${name.padEnd(15)} ${detail || ''}`);
}
const hint = (k) => R.keyHint(k);
const clip = (s, n = 70) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
// An error message as it would reach a log: no key in it, ever.
const safeMsg = (e, key) => clip(String((e && e.message) || e).split(key).join('[key]'), 140);

function within(ms, p) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timed out after ${ms / 1000}s`)), ms); })])
    .finally(() => clearTimeout(t));
}

/** Drain a gateway stream: the text, the sources and the usage. */
async function drain(gen, { stopAfterFirst = false } = {}) {
  let text = ''; let sources = []; let usage = null; let usageModel = null;
  for await (const c of gen) {
    if (typeof c === 'string') { text += c; if (stopAfterFirst && text) break; continue; }
    if (c && c.__annotations) sources = sources.concat(c.__annotations);
    if (c && c.__usage) { usage = c.__usage; usageModel = c.__usageModel; }
  }
  return { text, sources, usage, usageModel };
}

const usageLine = (u, m) => (u ? `${m ? `${m} · ` : ''}${u.prompt_tokens ?? u.input_tokens ?? '?'} in / ${u.completion_tokens ?? u.output_tokens ?? '?'} out` : 'no usage reported');

// The network, not the code: reported as a skip so a run from a locked-down
// network does not read as a broken provider path.
class Unreachable extends Error {}
const unreachable = (e) => e instanceof Unreachable || (e && !e.byok && (e.status === 503
  || /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|could not be reached/i.test(String(e.message || e))));

async function step(provider, name, ms, fn, key) {
  try { const detail = await within(ms, fn()); record(provider, name, true, detail); } catch (e) {
    if (unreachable(e)) { record(provider, name, null, 'provider unreachable from this network'); return; }
    record(provider, name, false, e && e.code ? `${e.code}: ${safeMsg(e, key)}` : safeMsg(e, key));
  }
}

async function positive(provider, key) {
  const auth = userAuth({ userId: null, provider, status: 'ok', apiKey: key });
  const inCtx = (fn) => () => runWithLlmAuth(auth, fn);
  const direct = provider !== 'openrouter';

  await step(provider, 'check', 20_000, async () => {
    const { outcome } = await checkKey(provider, key);
    if (outcome === 'retry') throw new Unreachable();
    if (outcome !== 'ok') throw new Error(`check said "${outcome}"`);
    return `key ${hint(key)}`;
  }, key);

  for (const [tier, routed] of Object.entries(TIER_MODEL)) {
    const runsOn = direct ? directModel(provider, routed).native : routed;
    await step(provider, tier, 90_000, inCtx(async () => {
      const r = await drain(G.llmStream('Answer in one word.', 'Reply with exactly the word: ok', routed));
      if (!/\bok\b/i.test(r.text)) throw new Error(`unexpected answer "${clip(r.text)}" from ${runsOn}`);
      if (!r.usage) throw new Error(`no usage from ${runsOn}: the call would go unmetered`);
      return usageLine(r.usage, runsOn);
    }), key);
  }

  await step(provider, 'history', 90_000, inCtx(async () => {
    const msgs = [
      { role: 'user', content: 'Remember the number 417.' },
      { role: 'assistant', content: 'Noted: 417.' },
      { role: 'user', content: 'What number did I ask you to remember? Digits only.' },
    ];
    const r = await drain(G.llmStreamWithHistory('Be brief.', msgs, TIER_MODEL.fast));
    if (!r.text.includes('417')) throw new Error(`lost the earlier turn: "${clip(r.text)}"`);
    return usageLine(r.usage);
  }), key);

  if (NO_WEB) record(provider, 'web', null, '--no-web');
  else {
    await step(provider, 'web', 120_000, inCtx(async () => {
      const model = OPENROUTER.webModel || TIER_MODEL.fast;
      const r = await drain(G.llmStream('Use web search. Cite sources.', 'What is the latest stable version of Node.js? One line.', model, { web: true }));
      if (!r.text.trim()) throw new Error('empty answer');
      if (!r.sources.length) throw new Error(`answered without sources: "${clip(r.text)}"`);
      return `${r.sources.length} source(s), e.g. ${clip(r.sources[0].url || r.sources[0].title, 60)}`;
    }), key);
  }

  if (!direct) record(provider, 'tools', null, 'OpenRouter rounds run in toolLoop.js, not the gateway');
  else {
    await step(provider, 'tools', 90_000, inCtx(async () => {
      const tools = [{ type: 'function', function: {
        name: 'get_weather', description: 'Current weather for a city.',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      } }];
      const res = await G.llmToolCompletion({
        model: TIER_MODEL.fast, tools, timeoutMs: 60_000,
        messages: [{ role: 'system', content: 'Use the tool to answer.' }, { role: 'user', content: 'What is the weather in Paris right now?' }],
      });
      const call = res && res.choices && res.choices[0] && res.choices[0].message && (res.choices[0].message.tool_calls || [])[0];
      if (!call) throw new Error('no tool call in the reply');
      const a = JSON.parse(call.function.arguments || '{}');
      if (!/paris/i.test(a.city || '')) throw new Error(`tool called with ${clip(call.function.arguments)}`);
      return `${call.function.name}(${clip(call.function.arguments, 40)})`;
    }), key);
  }

  await step(provider, 'stop', 60_000, inCtx(async () => {
    const t0 = Date.now();
    const r = await drain(G.llmStream('Write at length.', 'Count from 1 to 400, one number per line.', TIER_MODEL.fast), { stopAfterFirst: true });
    if (!r.text) throw new Error('no text before stopping');
    return `stopped after first text, ${((Date.now() - t0) / 1000).toFixed(1)}s`;
  }), key);
}

async function negative(provider) {
  const key = BAD_KEY[provider];
  await step(provider, 'bad-key check', 20_000, async () => {
    const { outcome } = await checkKey(provider, key);
    if (outcome === 'retry') throw new Unreachable();
    if (outcome !== 'invalid') throw new Error(`check said "${outcome}", expected "invalid"`);
    return 'rejected, as it should be';
  }, key);
  const auth = userAuth({ userId: null, provider, status: 'ok', apiKey: key });
  await step(provider, 'bad-key answer', 30_000, () => runWithLlmAuth(auth, async () => {
    try {
      await drain(G.llmStream('x', 'Reply with: ok', TIER_MODEL.fast));
    } catch (e) {
      if (e && e.code === 'byok_invalid_key' && e.status === 409) return `409 byok_invalid_key: "${clip(e.message)}"`;
      throw e;
    }
    throw new Error('answered on a made-up key');
  }), key);
}

(async () => {
  console.log('Own-key live check (ADR 0022). Model targets:');
  for (const p of ['anthropic', 'openai']) console.log(`  ${p}: ${Object.entries(TARGETS[p]).map(([t, m]) => `${t}=${m}`).join(', ')}`);
  console.log('');
  for (const provider of only) {
    if (!PROVIDERS.includes(provider)) { console.log(`unknown provider "${provider}"`); process.exitCode = 2; continue; }
    const key = process.env[ENV[provider]];
    if (key) await positive(provider, key.trim());
    else record(provider, 'live checks', null, `set ${ENV[provider]} to run them`);
    if (!SKIP_NEG) await negative(provider);
  }
  const failed = results.filter((r) => r.ok === false);
  console.log(`\n${results.filter((r) => r.ok).length} passed, ${failed.length} failed, ${results.filter((r) => r.ok === null).length} skipped or unreachable`);
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error('live check crashed:', (e && e.message) || e); process.exitCode = 1; });
