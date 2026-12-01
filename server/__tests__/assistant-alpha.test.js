import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * QuickMind Assistant is in alpha (2026-10-13), switched off for everyone.
 * Off, the server offers no Assistant action whatever a client reports, says
 * nothing about it to the model, answers no look, tells no plan it has it,
 * and never names it to anyone. Before this, a false "I texted Sam" was
 * corrected with "…only with QuickMind Assistant on, under Settings ›
 * Assistant": every user, on every client, was pointed at a feature they
 * could not see. The desktop has its own switch
 * (desktop/src/overlay/__tests__/assistant-alpha.test.js); both must be on.
 */
const require_ = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(SERVER, f), 'utf8');
const A = require_(path.join(SERVER, 'assistantCapabilities.js'));

describe('the switch', () => {
  it('is off unless ASSISTANT_ENABLED=true is set on the server', () => {
    expect(A.assistantEnabled({})).toBe(false);
    expect(A.assistantEnabled({ ASSISTANT_ENABLED: 'false' })).toBe(false);
    expect(A.assistantEnabled({ ASSISTANT_ENABLED: '1' })).toBe(false);
    expect(A.assistantEnabled({ ASSISTANT_ENABLED: 'true' })).toBe(true);
    expect(A.assistantEnabled({ ASSISTANT_ENABLED: ' TRUE ' })).toBe(true);
  });
});

describe('off, it is never named', () => {
  it('a false "I texted Sam" is still corrected, without pointing at the Assistant or its settings', async () => {
    const r = await A.afterAnswer({
      command: 'text Sam I\'m running late', reply: 'I\'ve texted Sam that you\'re running late.',
      offered: [], asked: null, pasted: false, plan: { assistant: true }, request: null, enabled: false,
    });
    expect(r.why).toBe('unavailable');
    expect(r.correction).toBe('Correction: I didn\'t do that. QuickMind can\'t do things in your apps for you.');
    expect(r.correction).not.toMatch(/Assistant|Settings|Pro\b/);
  });

  it('a plan without it is not told to upgrade for it either', async () => {
    const r = await A.afterAnswer({
      command: 'text Sam I\'m running late', reply: 'I\'ve texted Sam.',
      offered: [], asked: null, pasted: false, plan: { assistant: false }, request: { platform: 'darwin', actions: ['messages_send'] }, enabled: false,
    });
    expect(r.correction).not.toMatch(/Assistant|Pro\b/);
  });
});

describe('the routes', () => {
  const AI = read('routes/ai.js');

  it('a command: no offer, no assistant_offer, no prompt about it, and the correction stays unnamed', () => {
    // (… and never for a continuation, which finishes text: answer-continue.test.js)
    expect(AI).toMatch(/const _assistantOn = assistantCaps\.assistantEnabled\(\);\s*\/\/[^\n]*\n\s*const _assistantOffer = \(_assistantOn && !_continuing\)\s*\? assistantCaps\.offeredActions\(/);
    expect(AI).toMatch(/: \[\];/);
    expect(AI).toMatch(/if \(_assistantOn && assistantCaps\.readRequest\(assistantRequest\)\) \{/);
    expect(AI).toMatch(/const assistantCtx = _assistantOn \? assistantCaps\.promptBlock\(_assistantOffer\) \+ assistantCaps\.planLimitBlock\(assistantRequest, _plan\) : '';/);
    expect(AI).toMatch(/enabled: _assistantOn,/);
  });

  it('a look of the looking and clicking answers 404, before anything else', () => {
    const AGENT = read('routes/agent.js');
    const step = AGENT.slice(AGENT.indexOf("router.post('/step'"), AGENT.indexOf("router.post('/step'") + 400);
    expect(step).toMatch(/if \(!assistantEnabled\(\)\) return res\.status\(404\)\.json\(\{ error: 'Not found' \}\);/);
    expect(step.indexOf('assistantEnabled()')).toBeLessThan(step.indexOf('resolveUserId'));
  });

  it('no plan is told it has it, so Settings has nothing to show', () => {
    expect(read('routes/subscription.js')).toMatch(/assistant: require\('\.\.\/assistantCapabilities'\)\.assistantEnabled\(\) && !!plan\.assistant,/);
  });
});
