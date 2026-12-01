// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// A COMPANY'S APP IS THE COMPANY'S AI (ADR 0037). A GOFSCO admin, 2026-11-02:
// Settings › AI Model listed Claude Opus, GPT-5, Gemini and Llama with speed,
// quality and cost, and offered "Bring Your Own · $10/mo" with a "See plans"
// button, which opened an empty Account › Subscription page. "As a corporate
// account, nothing related to other models should show."
//
// So, in a company's app: no AI Model page and no model picker in the strip
// (the server runs a company's people on Auto, enforced: config.js
// ENTERPRISE_PLAN.modelSelection), no model named while it works and no
// provider's logo, and a button that asks for a plans page lands on Profile.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const company = { get: () => ({ enterprise: true, name: 'GOFSCO' }) };
afterEach(() => { delete window.qmBrand; document.body.innerHTML = ''; });

describe('no model page and no model picker in a company\'s app', () => {
  const PRELOAD = read('brand-preload.js');
  const HIDDEN = ['[data-settings-tab="aimodel"]', '#qmPanelAimodel', '.setting-row:has(#setPreferredModel)'];

  it('the company preload hides the AI Model tab, its page and the strip\'s model picker', () => {
    for (const sel of HIDDEN) expect(PRELOAD).toContain(sel);
  });

  it('…and those are the real elements: the tab and page in the main window, the picker in the strip', () => {
    document.body.innerHTML = read('overlay.html').replace(/<script[\s\S]*?<\/script>/g, '');
    expect(document.querySelector('[data-settings-tab="aimodel"]')).not.toBe(null);
    expect(document.querySelector('#qmPanelAimodel #qmModelList')).not.toBe(null);   // the vendor list
    expect(document.querySelector('#qmPanelAimodel #qmOwnKey')).not.toBe(null);      // the key plan offer
    document.body.innerHTML = read('mini-strip.html').replace(/<script[\s\S]*?<\/script>/g, '');
    const pick = document.getElementById('setPreferredModel');
    expect(pick.closest('.setting-row')).not.toBe(null);
    expect([...pick.options].map((o) => o.textContent)).toContain('Claude Opus 5.5');
  });
});

describe('a button asking for plans lands on Profile in a company\'s app', () => {
  let clicks;
  async function go(id) {
    const { switchView } = await import('../views.js');
    switchView(id);
    await new Promise((r) => setTimeout(r, 80));
  }
  beforeEach(() => {
    clicks = [];
    document.body.innerHTML = `
      <div class="view" id="profileView"></div><div class="view" id="settingsView"></div>
      <button data-acc-tab="profile"></button><button data-acc-tab="subscription"></button>
      <button data-settings-tab="aimodel"></button>`;
    for (const b of document.querySelectorAll('button')) b.addEventListener('click', () => clicks.push(b.dataset.accTab || b.dataset.settingsTab));
  });

  it('"See plans" (subscription) and "Add your key" (aimodel): Profile, never an empty page', async () => {
    window.qmBrand = company;
    await go('subscription');
    await go('aimodel');
    expect(clicks).toEqual(['profile', 'profile']);
  });

  it('QuickMind\'s own app goes where it asked', async () => {
    await go('subscription');
    await go('aimodel');
    expect(clicks).toEqual(['subscription', 'aimodel']);
  });
});

describe('no model named and no provider\'s logo while it works', () => {
  it('the strip\'s working label is "Generating…", whatever pick an earlier version stored', async () => {
    const S = await import('../../strip/state.js');
    S.setCFG({ ...S.CFG, preferredModel: 'claude-opus' });
    expect(S.modelDisplayLabel()).toBe('Using Claude Opus 5.5…');   // QuickMind's app
    window.qmBrand = company;
    expect(S.modelDisplayLabel()).toBe('Generating…');
  });

  it('the model glyph is the company\'s own mark, not Claude\'s or Gemini\'s', async () => {
    const { setGlyph } = await import('../../shared/status-line.js');
    const el = document.createElement('span');
    setGlyph(el, { phase: 'model', model: 'Claude Sonnet 4.5' });
    expect(el.innerHTML).toContain('claude-ai-icon.svg');            // QuickMind's app
    window.qmBrand = company;
    setGlyph(el, { phase: 'model', model: 'Gemini 2.5 Flash' });
    expect(el.innerHTML).not.toMatch(/claude-ai-icon|chatgpt-icon|google-gemini-icon|meta-color/);
    expect(el.innerHTML).toContain('assets/icons/1-icon.png');       // swapped for the company's logo by the preload
  });

  it('the pill\'s mark asks the brand first (floating-btn.js is a classic script)', () => {
    const src = read('floating-btn.js');
    const body = src.slice(src.indexOf('function _modelMark(model) {'), src.indexOf('\n}', src.indexOf('function _modelMark(model) {')));
    expect(body.indexOf('b.enterprise')).toBeGreaterThan(-1);
    expect(body.indexOf('b.enterprise')).toBeLessThan(body.indexOf('claude-ai-icon.svg'));
  });
});
