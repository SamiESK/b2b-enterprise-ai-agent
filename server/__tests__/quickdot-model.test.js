import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * QuickDot runs on its own fast model, thinking off (2026-11-05).
 *
 * "it is slow. the processing time of a quickdot actions. can we refine that
 * further". QUICKDOT.model was 'auto': the command router, reading the whole
 * request. Every QuickDot action's request ends with the output rules, and
 * those say "respond with exactly CANNOT_FULFILL", which the router's reply
 * pattern matches. So Polish, Shorten and Explain, on any text, all went to
 * Gemini 2.5 Flash with its 512-token thinking budget: seconds of hidden
 * reasoning before a light rewrite.
 *
 * These run QuickDot's real requests (the desktop's lib/transformCommand.js,
 * with the built-in prompts) through the real router and the real OpenRouter
 * request settings.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require_ = createRequire(import.meta.url);
const { QUICKDOT, OPENROUTER, PRICING, CREDITS, isPremiumModel } = require_(path.join(ROOT, 'server/config.js'));
const { __routing: R } = require_(path.join(ROOT, 'server/aiServices.js'));
const { _internal: OR } = require_(path.join(ROOT, 'server/openrouterClient.js'));
const { TIER_OF_KEY } = require_(path.join(ROOT, 'server/llmModels.js'));
const { DEFAULT_PROMPTS } = require_(path.join(ROOT, 'server/quickdotDefaults.js'));
const { buildTransformCommand } = require_(path.join(ROOT, 'desktop/lib/transformCommand.js'));

const TEXTS = {
  email: "Hey Sam, I wanted to check in; it's been a while & I'd love to catch up. Let me know when your free next week.",
  doc: '## Launch plan\n\n- **Budget**: sign-off by Friday\n- Hire two engineers\n\n| Owner | Task |\n| --- | --- |\n| Ana | Pricing copy |',
  code: "function add(a, b) {\n  return a + b; // its fine\n}",
};
const REQUESTS = [];
for (const p of DEFAULT_PROMPTS) {
  for (const [kind, text] of Object.entries(TEXTS)) {
    for (const rich of [false, true]) REQUESTS.push({ name: `${p.name} on ${kind}${rich ? ' (formatted)' : ''}`, command: buildTransformCommand({ instruction: p.prompt, text, rich }) });
  }
}

describe('every QuickDot action runs on QuickDot\'s own model, which does not think first', () => {
  it('the model is its own setting, Claude Haiku 5.5, not the command router', () => {
    expect(QUICKDOT.model).toBe('quickdot');
    expect(OPENROUTER.models.quickdot).toBe('anthropic/claude-haiku-5.5');
  });

  it('Polish, Shorten and Explain, plain or formatted, on an email, a document or code', () => {
    expect(REQUESTS.length).toBe(DEFAULT_PROMPTS.length * 6);
    for (const r of REQUESTS) {
      const model = R._selectModel({ preferredModel: QUICKDOT.model, command: r.command, historyLength: 0, allowPremium: true });
      expect(model.id, r.name).toBe(OPENROUTER.models.quickdot);
      // Thinking OFF: the one reasoning setting a Claude may be sent here.
      expect(OR._reasoningFor(model.id), r.name).toEqual({ reasoning: { enabled: false } });
    }
  });

  it('it is a base model: no premium credits, priced, the quick tier on a person\'s own key', () => {
    expect(isPremiumModel(OPENROUTER.models.quickdot)).toBe(false);
    expect(CREDITS.baseModels).toContain(OPENROUTER.models.quickdot);
    expect(PRICING.tokensPerMillionUsd[OPENROUTER.models.quickdot]).toEqual({ input: 0.10, output: 0.50 });
    expect(TIER_OF_KEY.quickdot).toBe('fast');
  });
});

describe('pricing QuickDot never undoes dictation\'s price (they are the same model today)', () => {
  const configPath = require_.resolve(path.join(ROOT, 'server/config.js'));
  const saved = process.env.PRICE_DICTATION_IN;
  afterEach(() => {
    if (saved === undefined) delete process.env.PRICE_DICTATION_IN; else process.env.PRICE_DICTATION_IN = saved;
    delete require_.cache[configPath];
  });
  it('a price set for dictation holds for the shared slug', () => {
    process.env.PRICE_DICTATION_IN = '0.2';
    delete require_.cache[configPath];
    const C = require_(configPath);
    expect(C.PRICING.tokensPerMillionUsd['anthropic/claude-haiku-5.5'].input).toBe(0.2);
  });
});

describe('the route', () => {
  const AI = readFileSync(path.join(ROOT, 'server/routes/ai.js'), 'utf8');
  const start = AI.indexOf("router.post('/quickdot'");
  const route = AI.slice(start, AI.indexOf('router.post(', start + 10));

  it('reads the quota, the plan\'s limit and the plan together, and still refuses on each', () => {
    expect(route).toMatch(/await Promise\.all\(\[checkQuota\(_qUid\), checkPlanLimit\(_qUid, 'ai'\), getUserPlan\(_qUid\)\]\)/);
    expect(route).toMatch(/if \(!_quota\.ok\) \{/);
    expect(route).toMatch(/if \(!_qPlan\.ok\) \{/);
  });

  it('asks whether premium is allowed only when the model could be premium', () => {
    expect(route).toMatch(/allowPremium: _qMayBePremium \? await allowPremium\(_qUid, _qPlanName\) : false/);
  });

  it('sends the answer whole, once escapes the model added are undone', () => {
    expect(route).toMatch(/undoAddedEscapes\(answer, command\)/);
    expect(route).toMatch(/const fullResponse = sanitizeOutput\(_fixed\.text\);/);
    expect(route).not.toMatch(/content: _clean/);
  });

  it('logs how long the whole answer took, on which model', () => {
    expect(route).toMatch(/\[TIMING\] quickdot answered in/);
  });
});
