import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Google Limited Use: Google user data must never be used to train
// generalized AI models. The rule rides on every AI request (providerPrivacy.js);
// these pin it so a routing tweak or a new call site cannot drop it quietly.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { privateProvider } = require('../providerPrivacy');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

describe('privateProvider', () => {
  it('denies data collection with no routing preference', () => {
    expect(privateProvider()).toEqual({ data_collection: 'deny' });
  });

  it('keeps the routing preference and adds the privacy terms', () => {
    expect(privateProvider({ order: ['Anthropic'], allow_fallbacks: true }))
      .toEqual({ order: ['Anthropic'], allow_fallbacks: true, data_collection: 'deny' });
  });

  it('cannot be relaxed by the caller', () => {
    expect(privateProvider({ data_collection: 'allow' }).data_collection).toBe('deny');
  });

  it('adds zdr only when OPENROUTER_ZDR=true', () => {
    expect(privateProvider()).not.toHaveProperty('zdr');
    const prev = process.env.OPENROUTER_ZDR;
    process.env.OPENROUTER_ZDR = 'true';
    delete require.cache[require.resolve('../providerPrivacy')];
    const fresh = require('../providerPrivacy');
    delete require.cache[require.resolve('../providerPrivacy')];
    expect(fresh.privateProvider({ sort: 'throughput' })).toEqual({ sort: 'throughput', data_collection: 'deny', zdr: true });
    if (prev === undefined) delete process.env.OPENROUTER_ZDR; else process.env.OPENROUTER_ZDR = prev;
  });
});

describe('every OpenRouter request carries the privacy terms', () => {
  it('openrouterClient: every chat-completions body spreads _providerFor, which always wraps privateProvider', () => {
    const src = read('openrouterClient.js');
    expect(src).toMatch(/function _providerFor\(model\)\s*\{\s*return \{ provider: privateProvider\(_routingFor\(model\)\) \};/);
    const bodies = src.match(/JSON\.stringify\(\{ model, messages[^\n]*/g) || [];
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    for (const b of bodies) expect(b).toContain('..._providerFor(model)');
    // Nothing else builds a provider object of its own.
    expect(src.match(/provider:/g)).toHaveLength(1);
  });

  it('toolLoop: privacy terms are set after the per-caller overrides', () => {
    const src = read('integrations/toolLoop.js');
    expect(src).toMatch(/\.\.\.extra,[\s\S]{0,200}provider: privateProvider\(extra\.provider\),/);
  });

  it('no other server file posts to OpenRouter chat completions', () => {
    const files = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === '__tests__') continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.js') && fs.readFileSync(p, 'utf8').includes('openrouter.ai/api/v1/chat/completions')) files.push(path.relative(path.join(__dirname, '..'), p));
      }
    };
    walk(path.join(__dirname, '..'));
    expect(files.sort()).toEqual(['integrations/toolLoop.js', 'openrouterClient.js']);
  });
});

describe('Deepgram text-to-speech opts out of model improvement', () => {
  it('sends mip_opt_out=true on /v1/speak', () => {
    const src = read('aiServices.js');
    const aura = src.slice(src.indexOf('function _auraOnce'), src.indexOf('/v1/speak'));
    expect(aura).toContain("mip_opt_out: 'true'");
  });
});
