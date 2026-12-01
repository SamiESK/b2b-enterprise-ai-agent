import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const C = require('../config');
const { MODEL_PICKS, RETIRED_PICKS, modelPick, OPENROUTER, PRICING } = C;
const M = OPENROUTER.models;

// The AI models a person can choose (2026-11-03): "remove Llama 4 Maverick,
// we don't use that anymore. Update Claude to use Opus 5.5 ... ChatGPT ...
// whatever is the latest and most cost efficient. Same thing with Gemini."
//
// One list, five places: the server (config.js), the desktop's main process
// (lib/modelPicks.js), the Settings cards (src/overlay/settings.js), the
// strip's dropdown (mini-strip.html) and the strip's "Using …" labels
// (src/strip/state.js). Before this, the strip offered eleven models and
// Settings five, so a pick in one could not be shown in the other.

describe('the choices', () => {
  it('are Auto, Claude Opus 5.5, GPT-6.1 Terra and Gemini 3.8 Flash', () => {
    expect(MODEL_PICKS).toEqual(['auto', 'claude-opus', 'gpt', 'gemini']);
    expect(M['claude-opus']).toBe('anthropic/claude-opus-5.5');
    expect(M['gpt']).toBe('openai/gpt-6.1-terra');
    expect(M['gemini']).toBe('google/gemini-3.8-flash');
  });

  it('no Llama, and no GPT model OpenAI shuts down on 2026-12-11, anywhere in the routing table', () => {
    const slugs = Object.values(M).join(' ');
    expect(slugs).not.toMatch(/llama|claude-opus-4\.1|openai\/gpt-5\b|gpt-5-mini|gpt-4o-mini/);
  });

  it('each has its own price: none falls to the $3/$15 default, and Opus is no longer billed at $15/$75', () => {
    for (const id of MODEL_PICKS.slice(1).concat('gpt-mini')) {
      expect(PRICING.tokensPerMillionUsd[M[id]], id).toBeDefined();
    }
    expect(PRICING.tokensPerMillionUsd[M['claude-opus']]).toEqual({ input: 4, output: 20 });
    expect(PRICING.tokensPerMillionUsd[M['gpt']]).toEqual({ input: 1, output: 5 });
    expect(PRICING.tokensPerMillionUsd[M['gemini']]).toEqual({ input: 0.75, output: 3.75 });
  });

  it('each is named after itself in the app, not after its OpenRouter id', () => {
    const { modelDisplayName } = require('../aiServices');
    expect(modelDisplayName(M['claude-opus'])).toBe('Claude Opus');
    expect(modelDisplayName(M['gpt'])).toBe('GPT-6.1 Terra');
    expect(modelDisplayName(M['gemini'])).toBe('Gemini 3.8 Flash');
  });
});

describe('a pick an earlier version stored, or an installed app still sends', () => {
  it('keeps its model family when the choice was renamed', () => {
    expect(modelPick('claude-opus-4-5')).toBe('claude-opus');
    expect(modelPick('gpt-5')).toBe('gpt');
    expect(modelPick('gemini-2.5-pro')).toBe('gemini');
    expect(modelPick('gemini-pro')).toBe('gemini');
  });

  it('is Auto when the choice is gone, never the unknown-model default (Sonnet, a premium model)', () => {
    for (const old of ['llama-4', 'llama-4-mav', 'claude-sonnet', 'claude-haiku', 'gpt-5-mini', 'gpt-4o', 'gpt-4o-mini', 'gemini-flash', 'gemini-flash-lite', 'fast-reply', 'something-new', '', null, undefined]) {
      expect(modelPick(old), String(old)).toBe('auto');
    }
    for (const id of MODEL_PICKS) expect(modelPick(id)).toBe(id);
  });

  it('every retired pick lands on a current choice, and no current choice is listed as retired', () => {
    for (const [old, now] of Object.entries(RETIRED_PICKS)) {
      expect(MODEL_PICKS, old).toContain(now);
      expect(MODEL_PICKS, old).not.toContain(old);
    }
  });

  it('the request route reads the person\'s pick through modelPick, after the plan lock', () => {
    expect(read('server/routes/ai.js')).toContain("const _effectiveModel = _plan.modelSelection ? modelPick(preferredModel) : 'auto';");
  });

  it('on a person\'s own key, an old card is still told what it runs as', () => {
    const { runsAs } = require('../routes/aiKeys')._internal;
    for (const provider of ['anthropic', 'openai']) {
      const out = runsAs(provider);
      for (const id of MODEL_PICKS) expect(out[id], `${provider} ${id}`).toBeTruthy();
      expect(out['gpt-5']).toBe(out['gpt']);
      expect(out['claude-opus-4-5']).toBe(out['claude-opus']);
      expect(out['gemini-2.5-pro']).toBe(out['gemini']);
    }
    expect(runsAs('anthropic')['claude-opus']).toBe('Claude Opus');
    expect(runsAs('openai')['gpt']).toBe('GPT-6.1 Terra');
  });
});

describe('the desktop offers exactly these', () => {
  it('its main process keeps the same list and maps old picks the same way', () => {
    const D = require('../../desktop/lib/modelPicks');
    expect([...D.MODEL_PICKS]).toEqual(MODEL_PICKS);
    expect({ ...D.RETIRED_PICKS }).toEqual({ ...RETIRED_PICKS });
    for (const raw of [...Object.keys(RETIRED_PICKS), ...MODEL_PICKS, 'whatever', '', undefined]) {
      expect(D.currentPick(raw), String(raw)).toBe(modelPick(raw));
    }
  });

  it('the Settings cards', () => {
    const src = read('desktop/src/overlay/settings.js');
    const list = src.slice(src.indexOf('const MODELS = ['), src.indexOf('];', src.indexOf('const MODELS = [')));
    expect([...list.matchAll(/\{ id: '([^']+)'/g)].map((m) => m[1])).toEqual(MODEL_PICKS);
    expect(list).toMatch(/name: 'Claude Opus 5\.5'/);
    expect(list).toMatch(/name: 'GPT-6\.1 Terra'/);
    expect(list).toMatch(/name: 'Gemini 3\.8 Flash'/);
    expect(list).not.toMatch(/Llama|Maverick/);
  });

  it('the strip\'s dropdown', () => {
    const html = read('desktop/mini-strip.html');
    const sel = html.slice(html.indexOf('id="setPreferredModel"'), html.indexOf('</select>', html.indexOf('id="setPreferredModel"')));
    expect([...sel.matchAll(/value="([^"]+)"/g)].map((m) => m[1])).toEqual(MODEL_PICKS);
  });

  it('the strip\'s "Using …" line, which reads as Auto\'s for anything else', () => {
    const src = read('desktop/src/strip/state.js');
    const labels = src.slice(src.indexOf('const _MODEL_LABELS = {'), src.indexOf('};', src.indexOf('const _MODEL_LABELS = {')));
    expect([...labels.matchAll(/^\s*'([^']+)':/gm)].map((m) => m[1])).toEqual(MODEL_PICKS);
    expect(src).toContain("return (_MODEL_LABELS[CFG.preferredModel] || _MODEL_LABELS.auto) + '\\u2026';");
  });

  it('settings saved, synced or read by the desktop go through currentPick', () => {
    const src = read('desktop/ipc/settings.js');
    expect(src).toContain('preferredModel: currentPick(store.get("preferredModel"');
    expect(src).toContain('const canonical = currentPick(settings.preferredModel);');
    expect(src).toContain('ipcMain.handle("get-strip-settings", () => _stripSettingsOut(store.get("stripSettings", {})));');
    expect(src).toContain("state.miniStripWindow.webContents.send('strip-settings-updated', _stripSettingsOut(s.stripSettings));");
    expect(src).toMatch(/merged\.preferredModel = currentPick\(merged\.preferredModel\)/);
  });
});
