import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const PRELOAD = read('brand-preload.js');

const OFF_ALL = ['meetings', 'quickDot', 'voice', 'dailyBrief'];

function bootPage(html, off) {
  document.documentElement.innerHTML = '<head></head><body></body>';
  const brand = { enterprise: true, name: 'Acme', off };
  const fake = { ipcRenderer: { sendSync: () => brand, on: () => {} }, contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } } };
  new Function('require', PRELOAD)((m) => (m === 'electron' ? fake : null));
  const body = html.slice(html.indexOf('<body'), html.lastIndexOf('</body>'));
  document.body.innerHTML = body.slice(body.indexOf('>') + 1).replace(/<script[\s\S]*?<\/script>/g, '');
  const st = document.querySelector('style[data-qm-brand="style"]');
  if (st && st.parentNode !== document.head) document.head.appendChild(st);
  return document;
}

function hidden(el) {
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    if (n.hidden && n.getAttribute('data-qm-feature')) return true;
    if (window.getComputedStyle(n).display === 'none') return true;
  }
  return false;
}

const STRIP_VOICE = ['#btnDictation', '#hotkeyBadgeDict', '#micBtn', '#noteDictation', '.waveform'];
const MAIN_VOICE = [
  '#chatsMicBtn', '#chatsListenConfirm', '#qmMicSelect', '#qmMicTestBtn', '#qmSetDictation', '#ntDictation',
  '[data-view="dictationsView"].nav-btn', '[data-view="dictionaryView"].nav-btn', '[data-view="snippetsView"].nav-btn',
  '#statWordsDictated', '#statMicTime', '#recentDictationsList', '#homeInsightBanner', '[data-ins-tab="voice"]', '#qmInsVoice',
];

describe('with voice off, no voice control is visible anywhere a member looks', () => {
  afterEach(() => { document.documentElement.innerHTML = '<head></head><body></body>'; });

  it('the pill and the strip: microphone buttons, the dictation badge, the waveform, the AI Voice switch', () => {
    bootPage(read('mini-strip.html'), OFF_ALL);
    for (const sel of STRIP_VOICE) {
      const el = document.querySelector(sel);
      expect(el, sel).toBeTruthy();
      expect(hidden(el), sel).toBe(true);
    }
    const aiVoice = document.getElementById('setAiVoiceMode');
    expect(hidden(aiVoice), 'AI Voice mode switch').toBe(true);
  });

  it('the main window: chat microphone, microphone settings, dictation shortcut, voice pages and tiles', () => {
    bootPage(read('overlay.html'), OFF_ALL);
    for (const sel of MAIN_VOICE) {
      const el = document.querySelector(sel);
      expect(el, sel).toBeTruthy();
      expect(hidden(el), sel).toBe(true);
    }
  });

  it('not one microphone icon is left showing in either page', () => {
    for (const page of ['mini-strip.html', 'overlay.html']) {
      bootPage(read(page), OFF_ALL);
      const mics = [...document.querySelectorAll('img[src*="mic"]')];
      expect(mics.length, page).toBeGreaterThan(0);
      for (const img of mics) expect(hidden(img), `${page}: ${img.outerHTML.slice(0, 80)}`).toBe(true);
    }
  });

  it('the controls stay for typing, and everything shows again with voice on', () => {
    bootPage(read('mini-strip.html'), OFF_ALL);
    expect(hidden(document.getElementById('cmdInput'))).toBe(false);
    expect(hidden(document.getElementById('sendBtn'))).toBe(false);
    expect(hidden(document.getElementById('btnCommand'))).toBe(true);
    expect(hidden(document.getElementById('btnAsk'))).toBe(false);
    bootPage(read('mini-strip.html'), ['meetings', 'quickDot']);
    expect(hidden(document.getElementById('btnCommand'))).toBe(false);
    expect(hidden(document.getElementById('appIconWrap'))).toBe(false);
    for (const sel of STRIP_VOICE.filter((x) => x !== '#noteDictation')) expect(hidden(document.querySelector(sel)), sel).toBe(false);
    bootPage(read('overlay.html'), ['meetings', 'quickDot']);
    expect(hidden(document.getElementById('chatsMicBtn'))).toBe(false);
    expect(hidden(document.querySelector('[data-view="dictionaryView"].nav-btn'))).toBe(false);
  });

  it('read aloud buttons are built marked as voice, so they hide too', async () => {
    bootPage(read('overlay.html'), OFF_ALL);
    window.qmBrand = { get: () => ({ enterprise: true, off: OFF_ALL }) };
    const strip = await import('../../strip/tts.js');
    const main = await import('../tts.js');
    for (const make of [strip.makeSpeakBtn, main.makeSpeakBtn]) {
      const btn = make(() => 'hello');
      document.body.appendChild(btn);
      expect(btn.getAttribute('data-qm-feature')).toBe('voice');
      expect(hidden(btn)).toBe(true);
    }
    expect(await main.isAiVoiceMode()).toBe(false);
  });
});

describe('with the daily brief off', () => {
  it('the Home card and the settings row are hidden', () => {
    bootPage(read('overlay.html'), OFF_ALL);
    expect(hidden(document.getElementById('homeBriefCard'))).toBe(true);
    expect(hidden(document.getElementById('qmToggleDailyBrief'))).toBe(true);
  });
});

describe('the home grid closes up', () => {
  it('one tile and one column when voice and meetings are off', () => {
    bootPage(read('overlay.html'), OFF_ALL);
    const css = document.querySelector('style[data-qm-brand="style"]').textContent;
    expect(css).toContain('.home-stats{grid-template-columns:repeat(1,1fr) !important;}');
    expect(css).toContain('.home-columns{grid-template-columns:1fr !important;}');
  });
});

describe('the main process follows the server', () => {
  const SF = require_(path.join(D, 'lib', 'serverFeatures.js'));
  const CF = require_(path.join(D, 'lib', 'companyFeatures.js'));
  const store = () => { const m = new Map(); return { get: (k, d) => (m.has(k) ? m.get(k) : d), set: (k, v) => m.set(k, v) }; };

  beforeEach(() => { SF._reset(); CF._setEnterpriseForTests(() => true); });
  afterEach(() => { SF._reset(); CF._setEnterpriseForTests(null); });

  it('everything is on until the server says otherwise', () => {
    SF.init({ store: store() });
    expect(SF.offList()).toEqual([]);
    expect(CF.has('voice')).toBe(true);
    expect(CF.off()).toEqual(['meetings', 'quickDot']);
  });

  it('the server\'s answer turns voice off, keeps it across restarts, and tells listeners once', () => {
    const s = store();
    SF.init({ store: s });
    const seen = [];
    SF.onChange((e) => seen.push(e));
    expect(SF.apply({ voice: { on: false, since: '2026-12-03T10:00:00Z' }, dailyBrief: { on: true, since: null } })).toBe(true);
    expect(SF.apply({ voice: { on: false }, dailyBrief: { on: true } })).toBe(false);
    expect(seen).toEqual([{ changed: ['voice'], off: ['voice'], reason: 'server' }]);
    expect(CF.has('voice')).toBe(false);
    expect(CF.has('dailyBrief')).toBe(true);
    SF._reset();
    SF.init({ store: s });
    expect(CF.off()).toEqual(['meetings', 'quickDot', 'voice']);
  });

  it('an answer that is not a list of switches changes nothing', () => {
    SF.init({ store: store() });
    SF.apply({ voice: { on: false } });
    for (const bad of [null, 'off', [], 3]) expect(SF.apply(bad)).toBe(false);
    expect(CF.has('voice')).toBe(false);
  });

  it('QuickMind\'s own app ignores the switches', () => {
    SF.init({ store: store() });
    SF.apply({ voice: { on: false } });
    CF._setEnterpriseForTests(() => false);
    expect(CF.has('voice')).toBe(true);
  });

  it('the tray leaves out the microphone and paste last dictation', () => {
    const { buildTrayTemplate } = require_(path.join(D, 'lib', 'trayMenu.js'));
    const labels = (o) => buildTrayTemplate({
      platform: 'win32', signedIn: true, tasks: [], calendar: { connected: false, meetings: [] }, lastDictation: true,
      mics: { devices: [{ id: 'a', label: 'Headset' }], selected: '', defaultLabel: 'Built-in' }, screenContext: true, ...o,
    }).map((i) => i.label).filter(Boolean);
    expect(labels({ voice: true })).toEqual(expect.arrayContaining(['Paste last dictation', 'Microphone']));
    const off = labels({ voice: false });
    expect(off).not.toContain('Paste last dictation');
    expect(off).not.toContain('Microphone');
  });
});

describe('wired where it matters', () => {
  it('the hotkeys: neither voice key starts anything, both say why (voice-off-hotkey.test.js drives them)', () => {
    const src = read('lib/shortcuts.js');
    expect(src.match(/if \(_voiceOff\(\)\) return _voiceOffKey\(\);/g)).toHaveLength(2);
  });

  it('the pill buttons, read aloud, the brief notifier, the microphone prompt', () => {
    expect(read('ipc/pill.js')).toMatch(/ipcMain\.on\("pill-trigger-dictation", \(\) => \{\s*if \(_voiceOff\(\)\) return;/);
    expect(read('ipc/pill.js')).toMatch(/ipcMain\.on\("pill-trigger-command", async \(\) => \{\s*if \(_voiceOff\(\)\) \{\s*try \{ windowManager\.togglePill\(store\);/);
    expect(read('main.js')).toMatch(/if \(!require\('\.\/lib\/companyFeatures'\)\.has\('voice'\)\) return \{ error: 'voice_off' \};/);
    expect(read('ipc/dailyBrief.js')).toMatch(/if \(_briefOff\(\)\) return;/);
    expect(read('ipc/micWatch.js')).toMatch(/if \(!require\('\.\.\/lib\/companyFeatures'\)\.has\('voice'\)\) return;/);
  });

  it('the policy refresh carries the server\'s switches in', () => {
    expect(read('lib/companyPolicy.js')).toMatch(/if \(r && r\.features\) \{ try \{ require\('\.\/serverFeatures'\)\.apply\(r\.features, \{ reason \}\);/);
  });

  it('onboarding skips the microphone and the voice tour', () => {
    const src = read('onboarding.js');
    expect(src).toMatch(/const VOICE_TOUR = new Set\(\['meet-pill', 'cmd-press', 'cmd-ai', 'dict-intro', 'dict-demo'\]\);/);
    expect(src).toMatch(/!\(noVoice && VOICE_TOUR\.has\(s\)\)/);
    expect(src).toMatch(/voiceOff\(\) \? \['access', 'screen'\] : \['mic', 'access', 'screen'\]/);
  });
});
