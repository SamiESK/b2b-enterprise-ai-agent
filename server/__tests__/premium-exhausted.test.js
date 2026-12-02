import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AI = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');
const GATE = readFileSync(path.join(SERVER, 'planGate.js'), 'utf8');

describe('premium_exhausted', () => {
  it('fires only on a paid plan, out of credits, on a premium model the user picked', () => {
    expect(AI).toMatch(/if \(_plan\.premiumModels && routingOpts\.allowPremium === false\) \{/);
    expect(AI).toMatch(/const _pickedId = OPENROUTER\.models\[_effectiveModel\];\s*\n\s*if \(_pickedId && isPremiumModel\(_pickedId\)\) \{/);
    expect(AI).toMatch(/type: 'premium_exhausted', model: require\('\.\.\/aiServices'\)\.modelDisplayName\(_pickedId\), resetsAt: _resetsAt, canBuy: _canBuy/);
  });

  it('is written before the answer streams', () => {
    const emit = AI.indexOf("type: 'premium_exhausted'");
    expect(emit).toBeGreaterThan(AI.indexOf('allowPremium: await allowPremium(userId, _plan)'));
    expect(emit).toBeLessThan(AI.indexOf('const WEB_HISTORY_MAX'));
  });

  it('knows when the credit period ends', () => {
    expect(GATE).toMatch(/async function currentPeriodEnd\(userId\)/);
    expect(GATE).toMatch(/currentPeriodStart, currentPeriodEnd,/);
    const { modelDisplayName } = require(path.join(SERVER, 'aiServices.js'));
    const { OPENROUTER } = require(path.join(SERVER, 'config.js'));
    expect(modelDisplayName(OPENROUTER.models['claude-opus'])).toBe('Claude Opus');
  });
});
