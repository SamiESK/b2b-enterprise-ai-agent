import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const PRELOAD = read('brand-preload.js');
const VOICE_OFF = ['meetings', 'quickDot', 'voice'];
const VOICE_ON = ['meetings', 'quickDot'];

function boot(html, off, { name = 'GOFSCO', probeWidth = 0 } = {}) {
  document.documentElement.innerHTML = '<head></head><body></body>';
  document.documentElement.removeAttribute('style');
  const body = html.slice(html.indexOf('<body'), html.lastIndexOf('</body>'));
  document.body.innerHTML = body.slice(body.indexOf('>') + 1).replace(/<script[\s\S]*?<\/script>/g, '');
  const real = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () {
    const r = real.call(this);
    if (probeWidth && this.classList && this.classList.contains('ask-btn') && !this.id) return { ...r, width: probeWidth };
    return r;
  };
  try {
    const brand = { enterprise: true, name, off };
    const fake = { ipcRenderer: { sendSync: () => brand, on: () => {} }, contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } } };
    new Function('require', PRELOAD)((m) => (m === 'electron' ? fake : null));
  } finally {
    Element.prototype.getBoundingClientRect = real;
  }
  return document;
}

const brandCss = () => (document.querySelector('style[data-qm-brand="style"]') || {}).textContent || '';

function hidden(el) {
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    if (window.getComputedStyle(n).display === 'none') return true;
  }
  return false;
}

afterEach(() => { document.documentElement.innerHTML = '<head></head><body></body>'; document.documentElement.removeAttribute('style'); });

describe('the pill with voice off: one button, the company logo and "Ask <company>"', () => {
  it('shows the Ask button in place of the strip glyph and the logo button', () => {
    boot(read('mini-strip.html'), VOICE_OFF);
    const ask = document.getElementById('btnAsk');
    expect(ask.tagName).toBe('BUTTON');
    expect(ask.getAttribute('type')).toBe('button');
    expect(hidden(ask)).toBe(false);
    expect(ask.querySelector('.ask-btn__label').textContent).toBe('Ask GOFSCO');
    expect(ask.getAttribute('aria-label')).toBe('Ask GOFSCO');
    expect(ask.querySelector('img').getAttribute('data-qm-brand-logo')).toBe('1');
    expect(ask.querySelector('img').getAttribute('src')).toMatch(/^data:image/);
    expect(hidden(document.getElementById('appIconWrap'))).toBe(true);
    expect(hidden(document.getElementById('btnCommand'))).toBe(true);
    expect(hidden(document.getElementById('btnDictation'))).toBe(true);
    const shown = [...document.querySelectorAll('#regionIdle > *')].filter((el) => !hidden(el));
    expect(shown.map((el) => el.id)).toEqual(['btnAsk']);
  });

  it('the pill is as wide as its content, and the glass is told that width', () => {
    boot(read('mini-strip.html'), VOICE_OFF, { probeWidth: 109.4 });
    expect(document.documentElement.style.getPropertyValue('--qm-ask-pill-w')).toBe('124px');
    expect(brandCss()).toContain('.surface.is-pill{width:var(--qm-ask-pill-w,132px) !important;}');
    const g = require_(path.join(D, 'lib', 'surfaceGeometry.js'));
    expect(g.measuresWidth('pill', { askPill: true })).toBe(true);
    expect(g.measuresWidth('pill', { askPill: false })).toBe(false);
    expect(g.measuresWidth('pill')).toBe(false);
    expect(g.measuresWidth('bar', { askPill: true })).toBe(false);
    expect(g.measuresWidth('busy')).toBe(true);
    expect(g.shapeForRung('pill', { x: 0, y: 0, width: 300, height: 300 }, { w: 124 }).w).toBe(124);
    const wm = read('lib/windowManager.js');
    expect(wm).toMatch(/const measured = known && surfaceGeometry\.measuresWidth\(rung, \{ askPill: _askPill\(\) \}\);/);
    expect(wm).toMatch(/function _askPill\(\) \{\s*try \{ return !require\('\.\/companyFeatures'\)\.has\('voice'\); \} catch \{ return false; \}/);
  });

  it('a click opens the strip', () => {
    expect(read('floating-btn.js')).toMatch(/getElementById\('btnAsk'\)\?\.addEventListener\('click', \(e\) => \{\s*e\.stopPropagation\(\);\s*if \(cur !== S\.IDLE\) return;\s*try \{ window\.floatAPI\.openStrip\(\); \} catch \{\}/);
  });

  it('with voice on nothing changes: no Ask button, no width of its own', () => {
    boot(read('mini-strip.html'), VOICE_ON, { probeWidth: 109 });
    expect(brandCss()).not.toContain('data-qm-when-off~="voice"');
    expect(brandCss()).not.toContain('--qm-ask-pill-w');
    expect(document.documentElement.style.getPropertyValue('--qm-ask-pill-w')).toBe('');
    expect(hidden(document.getElementById('appIconWrap'))).toBe(false);
    expect(hidden(document.getElementById('btnCommand'))).toBe(false);
    expect(read('css/collapsed-pill.css')).toMatch(/\.ask-btn \{\s*display: none;/);
  });
});

describe('Settings › Shortcuts with voice off', () => {
  it('hides Command Mode and Dictation, shows the organization card, keeps the Assistant Strip row', () => {
    boot(read('overlay.html'), VOICE_OFF);
    const card = document.getElementById('qmShortcutsVoiceOff');
    expect(hidden(card)).toBe(false);
    expect(card.querySelector('svg rect')).toBeTruthy();
    expect(card.querySelector('.qm-shortcuts-off__title').textContent).toBe('Voice is turned off by your organization');
    expect(card.querySelector('.qm-shortcuts-off__text').textContent).toBe('Dictation and spoken commands are not available, so their shortcuts are hidden. Ask your admin if you need them.');
    expect(hidden(document.getElementById('qmSetShortcut'))).toBe(true);
    expect(hidden(document.getElementById('qmSetDictation'))).toBe(true);
    expect(hidden(document.getElementById('qmSetStripToggle'))).toBe(false);
    expect(card.nextElementSibling.querySelector('#qmSetShortcut')).toBeTruthy();
  });

  it('with voice on the rows are there and the card is not', () => {
    boot(read('overlay.html'), VOICE_ON);
    expect(hidden(document.getElementById('qmSetShortcut'))).toBe(false);
    expect(hidden(document.getElementById('qmSetDictation'))).toBe(false);
    expect(brandCss()).not.toContain('data-qm-when-off~="voice"');
    expect(read('css/overlay/07-settings.css')).toMatch(/\.qm-shortcuts-off \{\s*display: none;/);
  });
});
