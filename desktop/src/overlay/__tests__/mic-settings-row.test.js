import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';


const ROOT = resolve(__dirname, '../../..');
const read = (...p) => readFileSync(resolve(ROOT, ...p), 'utf8');

const dev = (deviceId, label) => ({ kind: 'audioinput', deviceId, label, groupId: deviceId });
const DEVICES = [
  dev('default', 'Default - AirPods Pro (Bluetooth)'),
  dev('a1', 'AirPods Pro (Bluetooth)'),
  dev('b1', 'MacBook Pro Microphone (Built-in)'),
  dev('u1', 'Shure MV7 (14ed:1012)'),
];

let mic;
let saved = '';
const hint = () => document.getElementById('qmMicHint');
const select = () => document.getElementById('qmMicSelect');

beforeAll(async () => {
  const page = new DOMParser().parseFromString(read('overlay.html'), 'text/html');
  document.body.innerHTML = page.getElementById('qmMicSelect').closest('.qm-row').outerHTML;
  vi.stubGlobal('localStorage', {
    getItem: (k) => (k === 'qm_mic_device' ? saved : null),
    setItem: (k, v) => { if (k === 'qm_mic_device') saved = v; },
  });
  vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: async () => DEVICES, addEventListener() {} } });
  mic = await import('../microphone.js');
});
afterAll(() => { vi.unstubAllGlobals(); });

describe('the headset warning', () => {
  it('is yellow for a headset picked, or followed by Auto-detect', async () => {
    saved = 'a1';
    await mic.loadMicDevices();
    expect(hint().textContent).toMatch(/^⚠ Bluetooth headphones/);
    expect(hint().classList.contains('qm-row__sub--warn')).toBe(true);

    saved = 'auto';
    await mic.loadMicDevices();
    expect(hint().classList.contains('qm-row__sub--warn')).toBe(true);
  });

  it('is the plain hint again for the built-in mic or a wired one', async () => {
    saved = '';
    await mic.loadMicDevices();
    expect(hint().textContent).toMatch(/^Recommended\./);
    expect(hint().classList.contains('qm-row__sub--warn')).toBe(false);

    saved = 'u1';
    await mic.loadMicDevices();
    expect(hint().classList.contains('qm-row__sub--warn')).toBe(false);
  });

  it('follows the dropdown as it is changed', async () => {
    saved = '';
    await mic.loadMicDevices();
    select().value = 'a1';
    select().dispatchEvent(new Event('change'));
    expect(hint().classList.contains('qm-row__sub--warn')).toBe(true);
    select().value = '';
    select().dispatchEvent(new Event('change'));
    expect(hint().classList.contains('qm-row__sub--warn')).toBe(false);
    expect(hint().textContent).toMatch(/^Recommended\./);
  });

  it('wears the yellow of the app\'s other warning text', () => {
    const css = read('css', 'overlay', '07-settings.css');
    expect(css).toContain('.qm-row__sub--warn { color: #FCD34D; }');
    expect(read('css', 'overlay', '14-profile.css')).toMatch(/\.qm-pay__expiry\.is-warn \{ color: #fcd34d; \}/i);
  });
});

describe('the dropdown has room for the names', () => {
  it('a control of its own width, never flex:1 beside the hint', () => {
    const row = new DOMParser().parseFromString(read('overlay.html'), 'text/html')
      .getElementById('qmMicSelect').closest('.qm-row');
    expect(row.classList.contains('qm-row--wrap')).toBe(true);
    const control = row.querySelector('.qm-row__control');
    expect(control.classList.contains('qm-row__control--wide')).toBe(true);
    expect(control.getAttribute('style')).toBe(null);
    expect(row.querySelector('.qm-select').getAttribute('style')).toBe(null);
  });

  it('340px beside the text, under it when the row is too narrow, and no 240px cap', () => {
    const css = read('css', 'overlay', '07-settings.css');
    expect(css).toContain('.qm-row--wrap { flex-wrap: wrap; row-gap: 12px; }');
    expect(css).toContain('.qm-row--wrap > .qm-row__main { flex: 1 1 280px; }');
    expect(css).toContain('.qm-row__control--wide { flex: 0 0 340px; max-width: 100%; }');
    expect(css).toContain('.qm-row__control--wide .qm-select { flex: 1; min-width: 0; max-width: none; }');
  });
});
