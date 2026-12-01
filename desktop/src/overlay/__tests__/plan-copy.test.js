import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { planFeatures, planFeaturesRelativeTo } from '../../shared/plan-copy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const ROOT = path.resolve(D, '..');

/**
 * The plan cards said "All AI commands & unlimited meetings", "3× larger
 * premium-model pool", "Heaviest Opus / GPT / Gemini use" — hand-written,
 * vague, and unable to follow the env-tunable limits in server/config.js.
 * The lines are now computed from the plan table the API sends. These are the
 * three plans as config.js defaults them today.
 */
const FREE = { name: 'Free', price: 0, period: 'day', dailyAiCommands: 15, dailyDictationMin: 10, meetingsPerDay: 1, meetingMaxMinutes: 10, connectedApps: 1, modelSelection: false, premiumModels: false, chatImport: false, memory: false, rules: false, monthlyPremiumCredits: 0, fairUseAiCommands: null, fairUseDictationMin: null, scheduledTasks: 0 };
const PRO  = { name: 'Pro', price: 20, period: 'month', dailyAiCommands: null, dailyDictationMin: null, meetingsPerDay: null, meetingMaxMinutes: null, connectedApps: null, modelSelection: true, premiumModels: true, chatImport: true, memory: true, rules: true, monthlyPremiumCredits: 2000, fairUseAiCommands: 500, fairUseDictationMin: 300, scheduledTasks: 10 };
const MAX  = { ...PRO, name: 'Max', price: 40, monthlyPremiumCredits: 4000, fairUseAiCommands: 1000, fairUseDictationMin: 600, scheduledTasks: 25 };

describe('plan card lines say what the plan grants', () => {
  it('Free: the daily caps, Auto only, one app (no tasks: they are a paid feature)', () => {
    expect(planFeatures(FREE)).toEqual([
      '15 AI commands a day',
      '10 minutes of dictation a day',
      '1 meeting a day, up to 10 minutes',
      'Auto model only',
      '1 connected app',
    ]);
  });

  it('Pro: unlimited core, model choice, the credit number, the Pro-only features, unlimited apps', () => {
    expect(planFeatures(PRO)).toEqual([
      'Unlimited AI commands, dictation & meetings',
      'Choose your model — Claude, GPT, Gemini',
      '2,000 premium-model credits a month',
      'Long-term memory, custom rules & chat import',
      'Up to 10 scheduled tasks',
      'Unlimited connected apps',
    ]);
  });

  it('Max, relative to Pro: only what is more', () => {
    expect(planFeaturesRelativeTo(MAX, PRO)).toEqual([
      'Everything in Pro',
      '4,000 premium-model credits a month — 2× Pro',
      'Up to 25 scheduled tasks',
      'Highest daily ceilings — built for all-day use',
    ]);
  });

  it('follows the numbers, not the names — an env change shows up on the card', () => {
    expect(planFeatures({ ...FREE, dailyAiCommands: 30, connectedApps: 2 })).toContain('30 AI commands a day');
    expect(planFeatures({ ...FREE, dailyAiCommands: 30, connectedApps: 2 })).toContain('2 connected apps');
    expect(planFeatures({ ...PRO, monthlyPremiumCredits: 3500 })).toContain('3,500 premium-model credits a month');
    expect(planFeaturesRelativeTo({ ...MAX, monthlyPremiumCredits: 4000 }, PRO)).toContain('4,000 premium-model credits a month — 2× Pro');
  });
});

describe('wiring', () => {
  it('the API sends the plan table and the cards render from it', () => {
    const sub = readFileSync(path.join(ROOT, 'server', 'routes', 'subscription.js'), 'utf8');
    expect(sub).toMatch(/plans: publicPlans\(\),/);
    expect(sub).toMatch(/const PUBLIC_PLAN_FIELDS = \[/);
    expect(sub).toContain("'scheduledTasks',");
    const profile = readFileSync(path.join(D, 'src', 'overlay', 'profile.js'), 'utf8');
    expect(profile).toContain("import { planFeatures, planFeaturesRelativeTo, planFeaturesOwnKey } from '../shared/plan-copy.js';");
    expect(profile).toMatch(/renderPlanFeatures\(sub\.plans\)/);
  });

  it('the prices are $20 and $40 — in config, on the fallback card, and drawn from the API on load', () => {
    const cfg = readFileSync(path.join(ROOT, 'server', 'config.js'), 'utf8');
    expect(cfg).toMatch(/price: parseFloat\(process\.env\.PRICE_PRO\) \|\| 20,/);
    expect(cfg).toMatch(/price: parseFloat\(process\.env\.PRICE_MAX\) \|\| 40,/);
    const html = readFileSync(path.join(D, 'overlay.html'), 'utf8');
    expect(html).toContain('<span class="qm-plan-card__price">$20</span>');
    expect(html).toContain('<span class="qm-plan-card__price">$40</span>');
    expect(html).not.toMatch(/qm-plan-card__price">\$(25|45)</);
    const profile = readFileSync(path.join(D, 'src', 'overlay', 'profile.js'), 'utf8');
    expect(profile).toMatch(/priceEl\.textContent = `\$\$\{Number\.isInteger\(price\) \? price : price\.toFixed\(2\)\}`/);
  });

  it('the static fallback in overlay.html is the same wording', () => {
    const html = readFileSync(path.join(D, 'overlay.html'), 'utf8');
    expect(html).toContain('15 AI commands a day');
    expect(html).toContain('2,000 premium-model credits a month');
    expect(html).toContain('4,000 premium-model credits a month &mdash; 2&times; Pro');
    expect(html).toContain('Up to 10 scheduled tasks</div>');
    expect(html).toContain('Up to 25 scheduled tasks</div>');
    expect(html).not.toContain('6,000 premium-model credits');
    for (const gone of ['All AI commands &amp; unlimited meetings', 'Persistent Memory', 'Heaviest Opus', '3&times; larger premium-model pool', 'Unlimited dictations']) {
      expect(html).not.toContain(gone);
    }
  });
});
