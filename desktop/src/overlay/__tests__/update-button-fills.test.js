import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paintDownloading } from '../update-button.js';

// The Settings footer's update button while an update downloads (2026-10-22,
// option A on the design canvas). It took the busy face, whose spin turned the
// download arrow in circles. Now the button fills with the accent, left to
// right, under a still icon and the percentage; at 100% it is the accent
// button "Restart now" is next.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const ICON = '<svg class="down-icon"></svg>';

describe('paintDownloading', () => {
  let btn;
  beforeEach(() => {
    document.body.innerHTML = '<button class="qm-update-btn is-available" id="qmUpdateBtn"><span>Update available — 1.0.1037</span></button>';
    btn = document.getElementById('qmUpdateBtn');
  });

  it('fills the button to the percentage under a still icon, and takes no presses', () => {
    paintDownloading(btn, 10, ICON);
    expect(btn.className).toBe('qm-update-btn is-downloading');
    expect(btn.classList.contains('is-busy')).toBe(false);   // the spinning face
    expect(btn.disabled).toBe(true);
    expect(btn.querySelector('.qm-update-btn__fill').style.width).toBe('10%');
    expect(btn.querySelector('.down-icon')).not.toBeNull();
    expect(btn.textContent).toBe('Downloading 10%');
  });

  it('later progress moves the same fill, so its width eases instead of jumping', () => {
    paintDownloading(btn, 10, ICON);
    const fill = btn.querySelector('.qm-update-btn__fill');
    paintDownloading(btn, 64, ICON);
    expect(btn.querySelector('.qm-update-btn__fill')).toBe(fill);
    expect(fill.style.width).toBe('64%');
    expect(btn.textContent).toBe('Downloading 64%');
  });

  it('rounds and keeps the percentage between 0 and 100', () => {
    expect(paintDownloading(btn, 63.6, ICON)).toBe(64);
    expect(paintDownloading(btn, 140, ICON)).toBe(100);
    expect(btn.querySelector('.qm-update-btn__fill').style.width).toBe('100%');
    expect(paintDownloading(btn, -5, ICON)).toBe(0);
    expect(paintDownloading(btn, undefined, ICON)).toBe(0);
  });

  it('builds the face again after another state replaced it', () => {
    paintDownloading(btn, 30, ICON);
    btn.className = 'qm-update-btn is-error';
    btn.innerHTML = "<span>Couldn't check</span>";
    paintDownloading(btn, 5, ICON);
    expect(btn.className).toBe('qm-update-btn is-downloading');
    expect(btn.querySelector('.qm-update-btn__fill').style.width).toBe('5%');
  });
});

describe('its styles', () => {
  const css = read('css/overlay/07-settings.css');
  const rule = (sel) => (css.match(new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`)) || [])[1] || '';

  it('the fill is the accent, eases its width, and sits under the icon and label', () => {
    expect(rule('.qm-update-btn__fill')).toMatch(/position: absolute;[^}]*background: var\(--qm-accent\);[^}]*transition: width 0\.25s ease;/);
    expect(rule('.qm-update-btn.is-downloading')).toMatch(/position: relative; overflow: hidden; min-width: 152px;/);
    expect(css).toMatch(/\.qm-update-btn\.is-downloading > svg,\s*\.qm-update-btn__label \{ position: relative;/);
    expect(css).toMatch(/prefers-reduced-motion: reduce\) \{ \.qm-update-btn__fill \{ transition: none; \} \}/);
  });

  it('nothing spins while it downloads; checking keeps its spinner', () => {
    expect(css).not.toMatch(/is-downloading[^{]*\{[^}]*animation/);
    expect(rule('.qm-update-btn.is-busy svg')).toMatch(/animation: qm-spin/);
    expect(read('src/overlay/settings.js')).not.toMatch(/case 'downloading':[^\n]*is-busy/);
  });
});
