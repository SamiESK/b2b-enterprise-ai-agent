import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const C = require('../config');

// ADR 0022, phase 4 — the Bring Your Own plan ($10): everything in Pro, with
// all of the user's AI on their own key, no included credits, and no QuickMind
// AI to fall back on. Own keys are allowed on Bring Your Own, Pro and Max.

describe('the Bring Your Own plan', () => {
  const byo = C.getPlan('byo');

  it('is $10 a month, with Pro\'s features', () => {
    expect(byo).toMatchObject({ name: 'Bring Your Own', price: 10, period: 'month' });
    const pro = C.getPlan('pro');
    for (const f of ['modelSelection', 'chatImport', 'memory', 'rules', 'aiApps', 'dailyAiCommands', 'dailyDictationMin', 'meetingsPerDay', 'meetingMaxMinutes', 'connectedApps', 'fairUseAiCommands', 'fairUseDictationMin', 'fairUseMeetings']) {
      expect(byo[f], f).toEqual(pro[f]);
    }
  });

  it('includes no credits and sells no packs (premiumModels is the pool, not model access)', () => {
    expect(byo.monthlyPremiumCredits).toBe(0);
    expect(byo.premiumModels).toBe(false);
    expect(read('routes/billing.js')).toMatch(/if \(!plan\.premiumModels\) return res\.status\(403\)/);
  });

  it('needs a key; Pro and Max may use one; Free may not', () => {
    expect(byo).toMatchObject({ ownKey: true, ownKeyRequired: true });
    expect(C.getPlan('pro').ownKey).toBe(true);
    expect(C.getPlan('max').ownKey).toBe(true);
    expect(C.getPlan('pro').ownKeyRequired).toBeFalsy();
    expect(C.getPlan('free').ownKey).toBe(false);
  });

  it('keeps hidden ceilings on what QuickMind still pays for, sized for $10', () => {
    expect(C.dailyCostCapUsd('byo')).toBe(1.5);
    expect(C.monthlyCostCapUsd('byo')).toBe(6);
  });
});

describe('one list of plans, everywhere a plan is named', () => {
  it('PLAN_KEYS is the plan table, in display order', () => {
    expect(C.PLAN_KEYS).toEqual(['free', 'byo', 'pro', 'max']);
  });

  it('admin, the plan overrides and the Subscription response all read it', () => {
    expect(read('routes/admin.js')).toContain('if (!PLAN_KEYS.includes(plan)) {');
    expect(read('migrations.js')).toContain("if (!require('./config').PLAN_KEYS.includes(plan))");
    expect(read('routes/subscription.js')).toContain('for (const key of PLAN_KEYS) {');
    expect(read('routes/subscription.js')).toContain("'ownKey', 'ownKeyRequired',");
  });

  it('Stripe maps its own price to the plan, both ways', () => {
    const s = read('stripeClient.js');
    expect(s).toContain("byo: process.env.STRIPE_PRICE_BYO || '',");
    expect(s).toContain("if (priceId && priceId === PRICE_IDS.byo) return 'byo';");
  });
});

describe('/api/ai-keys knows the plan', () => {
  const src = read('routes/aiKeys.js');

  it('refuses to save or switch on a key on a plan without own keys, before any call to a provider', () => {
    const put = src.slice(src.indexOf("router.put('/:provider'"));
    expect(put.indexOf('planAllows(userId)')).toBeLessThan(put.indexOf('checkKey('));
    expect(src).toMatch(/if \(provider !== null && !\(await planAllows\(userId\)\)\) return sendError\(res, 403, 'plan_required'\);/);
  });

  it('tells the app whether the plan allows or needs a key, and what each model runs as', () => {
    expect(src).toContain('plan: { name: planName, allowed: !!plan.ownKey, required: !!plan.ownKeyRequired },');
    expect(src).toContain('runsAs: runsAs(active && active.provider),');
  });

  it('the lookup reads the plan with the key in one query, and the code has its own sentence', () => {
    // A company's member reads the company's keys (one per provider since the
    // 2026-11-06 addendum's phase 2), never their own (ADR 0037 addendum).
    expect(read('llmKeys.js')).toMatch(/FROM users u\s+LEFT JOIN company_members cm ON cm\.user_id = u\.id\s+LEFT JOIN LATERAL \([\s\S]*?FROM company_ai_keys WHERE company_id = cm\.company_id\s+\) ck ON TRUE\s+LEFT JOIN company_ai_settings cs ON cs\.company_id = cm\.company_id\s+LEFT JOIN user_llm_keys k ON k\.user_id = u\.id AND k\.active AND cm\.user_id IS NULL/);
    expect(require('../llmKeyRules').byokError('byok_key_required', null).message).toMatch(/runs AI on your own key/);
  });
});
